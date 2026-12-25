/** The addresses a website serves for Tab Connect: as a fetch handler, and over HTTP through Express-style middleware. */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";

import { connectHandler, expressConnect } from "../dist/connect/index.js";
import { personOf, shop, silent, SITE, value } from "./connect-world.mjs";

const TAB = "https://tabai.tech";
const customerOf = (request) => {
  const cookie = typeof request.headers.get === "function" ? request.headers.get("cookie") : request.headers.cookie;
  const id = /session=(\w+)/.exec(cookie ?? "")?.[1];
  return id === undefined ? null : { id, account: `${id}@example.com` };
};

async function served(options) {
  const world = await shop(options);
  const handle = connectHandler(world.connect, { customerOf, logger: silent });
  const call = async (method, path, { origin = SITE, body, type = "application/json", session = "ada" } = {}) => {
    const headers = { ...(origin === null ? {} : { origin }), ...(session === null ? {} : { cookie: `session=${session}` }), ...(body === undefined ? {} : { "content-type": type }) };
    const answer = await handle(new Request(`${SITE}/tab/${path}`, { method, headers, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) }));
    const text = await answer.text();
    return { status: answer.status, headers: answer.headers, body: text === "" ? null : JSON.parse(text) };
  };
  return { ...world, handle, call };
}

test("from the button's first look to an approval that Tab's page reports", async () => {
  const { chain, call, connect, open, approve } = await served();
  const ada = personOf(chain, "11");
  const first = await call("GET", "status");
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), "no-store");
  assert.deepEqual(first.body, {
    chain: "mechain_400-1",
    service: "shop.example",
    offer: { plan: null, cap: "50000000", lasts: 30 * 86_400, asset: { denom: "umec", symbol: "MEC", decimals: 8 } },
    connection: { state: "none", reason: null, plan: null, key: null, did: null, cap: "0", spent: "0", until: null, paidThrough: null, owed: null, asset: { denom: "umec", symbol: "MEC", decimals: 8 } },
    request: null,
    manageUrl: "https://tabai.tech/agents?chain=mechain_400-1",
    settleUrl: "https://tabai.tech/home?chain=mechain_400-1",
  });
  const made = await call("POST", "connect", { body: {} });
  assert.equal(made.status, 200);
  const { code, ticket } = made.body;
  assert.deepEqual((await call("GET", `status?ticket=${ticket}`)).body.request, { status: "open", opened: false });
  assert.equal((await call("GET", `status?ticket=${ticket}`, { session: "bob" })).body.request, null, "nobody else's");

  // Tab's page, on its own origin, without a session.
  const { request } = await open(code);
  assert.equal(request.account, "ada@example.com");
  const tab = (body) => call("POST", "answer", { origin: TAB, session: null, body });
  const consent = await tab({ type: "consent", ref: request.ref, did: ada.did });
  assert.equal(consent.status, 200);
  assert.equal(consent.headers.get("access-control-allow-origin"), TAB);
  assert.match((await tab({ type: "prove", ref: request.ref, challenge: "a-challenge-of-the-page" })).body.signature, /^[0-9a-f]{128}$/);
  value((await approve(ada, code, undefined, { consent: consent.body.signature })).sent);
  assert.equal((await call("GET", `status?ticket=${ticket}`)).body.connection.state, "finishing");
  assert.equal((await call("GET", `status?ticket=${ticket}&wait=1`)).body.connection.state, "active");
  assert.deepEqual((await tab({ type: "landed", ref: request.ref })).body, { state: "active", reason: null });
  const after = (await call("GET", `status?ticket=${ticket}`)).body;
  assert.equal(after.connection.state, "active");
  assert.equal(after.connection.cap, "50000000");
  assert.equal(after.request.status, "approved");
  assert.equal((await call("POST", "connect", { body: {} })).status, 409);
  // What is on the tab, and by when it is settled.
  const { settleBy } = value(await connect.owed("ada"));
  assert.equal(settleBy, null);
  value(await connect.charge("ada", { tool: "photo", id: "one" }));
  assert.deepEqual((await call("GET", "status")).body.connection.owed, { amount: "1000000", settleBy: chain.time + 300, overdue: false });
  // Where to put it right: what is paid or unfrozen on Tab's home page, everything else beside the approvals.
  const sentTo = async () => new URL((await call("GET", "status")).body.manageUrl).pathname;
  assert.equal(await sentTo(), "/agents");
  chain.freeze(ada.did);
  assert.equal(await sentTo(), "/home");
  chain.freeze(ada.did, false);
  const ended = await call("POST", "end", { body: {} });
  assert.equal(ended.body.connection.state, "ended");
});

test("a plan is asked for by its id", async () => {
  const { call, open } = await served();
  const status = (await call("GET", "status?plan=pro")).body;
  assert.deepEqual(status.offer, { plan: "pro", unitPrice: "5000000", every: "day", payments: 5, asset: { denom: "umec", symbol: "MEC", decimals: 8 } });
  const { code } = (await call("POST", "connect", { body: { plan: "pro" } })).body;
  assert.equal((await open(code)).request.plan.id, "pro");
  assert.equal((await call("GET", "status?plan=gold")).body.error.code, "PLAN_UNKNOWN");
});

test("only the website's own pages, and only for whoever is signed in", async () => {
  const { call, relay } = await served();
  for (const route of ["connect", "end"]) {
    assert.equal((await call("POST", route, { body: {}, origin: "https://evil.example" })).body.error.code, "ORIGIN_REFUSED");
    assert.equal((await call("POST", route, { body: {}, origin: null })).status, 403);
    assert.equal((await call("POST", route, { body: {}, origin: TAB })).status, 403, "not even Tab's");
    assert.equal((await call("POST", route, { body: "{}", type: "text/plain" })).body.error.code, "BODY_INVALID");
    assert.equal((await call("POST", route, { body: {}, session: null })).status, 401);
    assert.equal((await call("GET", route)).status, 405);
  }
  const signedOut = await call("GET", "status", { session: null });
  assert.deepEqual([signedOut.status, signedOut.body.error.code], [401, "NOT_SIGNED_IN"]);
  assert.equal(signedOut.headers.get("access-control-allow-origin"), null);
  assert.equal(relay.requests.size, 0);
  assert.equal((await call("GET", "nothing")).status, 404);
  for (const inherited of ["constructor", "__proto__", "toString", "hasOwnProperty", ""]) assert.equal((await call("GET", inherited)).status, 404, inherited);
});

test("the address for Tab's page answers Tab's page alone, and only what it is for", async () => {
  const { call } = await served();
  const preflight = await call("OPTIONS", "answer", { origin: TAB, session: null });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), TAB);
  assert.equal(preflight.headers.get("access-control-allow-headers"), "content-type");
  assert.equal(preflight.headers.get("access-control-allow-credentials"), null);
  assert.equal((await call("POST", "answer", { origin: SITE, body: {} })).status, 403);
  const ask = async (body, more = {}) => (await call("POST", "answer", { origin: TAB, session: null, body, ...more })).body.error.code;
  assert.equal(await ask({ type: "consent", ref: "x" }), "BODY_INVALID");
  assert.equal(await ask({ type: "consent", ref: "x", did: "1" }), "NOTE_INVALID");
  assert.equal(await ask({ type: "charge", ref: "x" }), "BODY_INVALID");
  assert.equal(await ask("[]"), "BODY_INVALID");
  assert.equal(await ask("{"), "BODY_INVALID");
  assert.equal(await ask(JSON.stringify({ type: "consent", ref: "x".repeat(9_000), did: "1" })), "BODY_INVALID");
});

test("a body that goes on and on is read no further than the most this takes", async () => {
  const { handle } = await served();
  let given = 0;
  const body = new ReadableStream({
    pull(controller) {
      given += 1;
      if (given > 1_000) controller.close();
      else controller.enqueue(new Uint8Array(4_096).fill(120));
    },
  });
  const answer = await handle(new Request(`${SITE}/tab/answer`, { method: "POST", headers: { origin: TAB, "content-type": "application/json" }, body, duplex: "half" }));
  assert.equal(answer.status, 400);
  assert.ok(given < 10, `${given} pieces were read`);
});

test("the button is served to anybody, as a script a browser may keep for an hour", async () => {
  const { handle } = await served();
  const answer = await handle(new Request(`${SITE}/tab/button.js`));
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.equal(answer.headers.get("cache-control"), "public, max-age=3600");
  assert.match(await answer.text(), /^\/\*! The Pay with Tab button.*customElements/s);
  assert.equal((await handle(new Request(`${SITE}/tab/button.js`, { method: "POST" }))).status, 405);
});

test("the button and its React component load on a server, where there are no elements", async () => {
  const button = await import("../dist/button/index.js");
  const { PayWithTab } = await import("../dist/react/index.js");
  assert.equal(button.PAY_WITH_TAB, "pay-with-tab");
  assert.doesNotThrow(() => button.definePayWithTab());
  assert.equal(typeof PayWithTab, "function");
});

test("a relay that is down is not in the way of the rest", async () => {
  const { chain, call, connect, connected, relay } = await served();
  await connected(personOf(chain, "11"), "ada");
  const { ticket } = value(await connect.invite("ada", { again: true }));
  relay.down = true;
  const status = await call("GET", `status?ticket=${ticket}`);
  assert.equal(status.status, 200);
  assert.equal(status.body.connection.state, "active");
  assert.equal(status.body.request, null);
});

test("a node that refuses is told to the website's log, and to the customer in plain words", async () => {
  const world = await shop();
  const warned = [];
  const handle = connectHandler(world.connect, { customerOf, logger: { ...silent, warn: (message, context) => warned.push([message, context]) } });
  const ask = (path, init = {}) => handle(new Request(`${SITE}/tab/${path}`, { ...init, headers: { origin: SITE, cookie: "session=ada", "content-type": "application/json" } }));
  world.chain.smartQuery = async (contract) => ({ ok: false, error: { category: "UPSTREAM", code: "RPC_FAILED", message: `reading a query of ${contract} failed: Bad status on response: 403`, retryable: true } });
  for (const [path, init] of [["status"], ["connect", { method: "POST", body: "{}" }], ["end", { method: "POST", body: "{}" }]]) {
    warned.length = 0;
    const answer = await ask(path, init);
    assert.equal(answer.status, 502, path);
    assert.deepEqual(await answer.json(), { error: { code: "RPC_FAILED", message: "Tab does not answer just now. Try again in a moment." } });
    assert.equal(warned.length, 1);
    assert.match(warned[0][1].message, /Bad status on response: 403/);
  }
  // What the website itself got wrong is said as it is, for whoever is building it.
  const wrong = await handle(new Request(`${SITE}/tab/status?plan=gold`, { headers: { cookie: "session=ada" } }));
  assert.match((await wrong.json()).error.message, /gold|plan/);
});

test("what is for the site's own people stays in its log, and the customer is told what they can do", async () => {
  const world = await shop();
  const ada = personOf(world.chain, "11");
  const warned = [];
  const handle = connectHandler(world.connect, { customerOf, logger: { ...silent, warn: (message, context) => warned.push(context) } });
  const post = async (path) => (await (await handle(new Request(`${SITE}/tab/${path}`, { method: "POST", body: "{}", headers: { origin: SITE, cookie: "session=ada", "content-type": "application/json" } }))).json()).error;
  // Another tab of the same customer approved it, and this one does not know yet.
  await world.connected(ada, "ada");
  assert.deepEqual(await post("connect"), { code: "ALREADY_CONNECTED", message: "You approved this already. Load this page again to see it." });
  assert.match(warned[0].message, /again: true/);
  // Nothing was charged yet and the person froze their account.
  world.chain.owners.get(ada.did).frozen = true;
  const ended = await post("end");
  assert.deepEqual(ended, { code: "CANNOT_END_YET", message: "This cannot be ended from here just now. Stop it in Tab, where you always can." });
  assert.match(warned[1].message, /frozen/);
  // What Tab's server says of the site is not for its customers.
  const bob = await shop({ fetchImpl: async () => new Response(JSON.stringify({ error: { category: "AUTHORISATION", code: "CONNECT_NOT_CURATED", message: "on Mainnet only services Tab's curation has reviewed may ask people to connect" } }), { status: 403, headers: { "content-type": "application/json" } }) });
  const refused = connectHandler(bob.connect, { customerOf, logger: { ...silent, warn: (message, context) => warned.push(context) } });
  const { error } = await (await refused(new Request(`${SITE}/tab/connect`, { method: "POST", body: "{}", headers: { origin: SITE, cookie: "session=ada", "content-type": "application/json" } }))).json();
  assert.equal(error.message, "This does not work here just now. Whoever runs this site can see why.");
  assert.match(warned[2].message, /curation/);
});

test("over HTTP, before and after a body parser, beside the website's own pages", async () => {
  const world = await shop();
  const middleware = expressConnect(world.connect, { customerOf, logger: silent });
  for (const parse of [false, true]) {
    const server = createServer(async (request, response) => {
      if (parse && request.method === "POST") {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        request.body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      }
      middleware(request, response, () => response.end("the website's own page"));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const post = (path, headers, body) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
      assert.equal(await (await fetch(`${base}/cart`)).text(), "the website's own page");
      assert.equal(await (await fetch(`${base}/tabs/status`)).text(), "the website's own page");
      const made = await post("/tab/connect", { origin: SITE, cookie: "session=ada" }, "{}");
      assert.equal(made.status, 200);
      assert.match((await made.json()).code, /^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
      assert.equal((await post("/tab/connect", { origin: "https://evil.example", cookie: "session=ada" }, "{}")).status, 403);
      const preflight = await fetch(`${base}/tab/answer`, { method: "OPTIONS", headers: { origin: TAB } });
      assert.equal(preflight.status, 204);
      if (!parse) assert.equal((await post("/tab/answer", { origin: TAB }, JSON.stringify({ type: "x".repeat(10_000) }))).status, 400);
      assert.equal((await (await fetch(`${base}/tab/status`, { headers: { cookie: "session=ada" } })).json()).connection.state, "none");
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }
});

test("a session that cannot be read is an error for the website, not for the customer's browser to read", async () => {
  const { connect } = await shop();
  const seen = [];
  const handle = connectHandler(connect, { customerOf: () => Promise.reject(new Error("the session store is down: secret-host:6379")), logger: { ...silent, error: (message, fields) => seen.push({ message, fields }) } });
  const answer = await handle(new Request(`${SITE}/tab/status`));
  assert.equal(answer.status, 500);
  assert.ok(!(await answer.text()).includes("secret-host"));
  assert.equal(seen.length, 1);
});
