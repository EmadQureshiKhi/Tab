/** The shop with a stand-in for Tab: who is charged for what, and what a customer is told. */

import assert from "node:assert/strict";
import { after, test } from "node:test";

import { MAX_WORDS, poster } from "./posters.mjs";
import { plansFrom, prices, usage } from "./sells.mjs";
import { createSessions } from "./sessions.mjs";
import { createShop } from "./shop.mjs";

const SECRET = "a".repeat(64);
const ORIGIN = "https://posters.example";
const ok = (value) => ({ ok: true, value });
const no = (code, message, reason) => ({ ok: false, error: { category: "AUTHORISATION", code, message, retryable: false, ...(reason ? { details: { reason: code } } : {}) } });

/** What `createTabConnect` makes, as far as the shop asks it. */
const tab = {
  pro: ok({ active: false, connection: { state: "none" }, reason: { code: "NOT_CONNECTED", message: "Tab is not connected yet." } }),
  refusal: undefined,
  charged: [],
  givenBack: false,
  chainId: "mechain_400-1",
  serviceId: "acme.posters",
  site: { origin: ORIGIN, path: "/tab", appUrl: "https://tab.example", plans: ["pro"], usage: true },
  asset: () => ({ symbol: "MEC", decimals: 8, denom: "umec" }),
  subscription: async () => tab.pro,
  async charge(customer, { tool, id }) {
    if (tab.refusal) return tab.refusal;
    const mark = `${customer} ${tool} ${id}`;
    const before = tab.charged.includes(mark);
    if (!before) tab.charged.push(mark);
    return ok({ amount: 200_000n, denom: "umec", before, givenBack: before && tab.givenBack });
  },
};

const server = createShop({ tab, secret: SECRET, siteUrl: ORIGIN }).listen(0);
await new Promise((resolve) => server.once("listening", resolve));
after(() => server.close());
const call = (path, { method = "GET", cookie, body, origin = ORIGIN, type = "application/json" } = {}) =>
  fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method,
    redirect: "manual",
    headers: { ...(cookie ? { cookie } : {}), ...(method === "POST" ? { origin, "content-type": type } : {}) },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
const signUp = async (name) => {
  const response = await call("/sign-up", { method: "POST", body: new URLSearchParams({ name }).toString(), type: "application/x-www-form-urlencoded" });
  assert.equal(response.status, 303);
  return response.headers.get("set-cookie").split(";")[0];
};
const ask = async (cookie, words = "Hello wall", style = "sea") => {
  const response = await call("/posters", { method: "POST", cookie, body: { words, style } });
  return [response.status, await response.json()];
};

test("what is approved can be charged: the plan and the usage have a price and the same currency", () => {
  const { pro } = plansFrom();
  assert.deepEqual([pro.every, plansFrom("120").pro.every], ["month", 120]);
  assert.ok(Object.hasOwn(prices, pro.tool) && Object.hasOwn(prices, "poster"));
  assert.ok(Number(usage.cap) >= Number(prices.poster));
});

test("a poster is charged once, however often it is asked for, and another one is another charge", async () => {
  const ada = await signUp("Ada");
  const [status, first] = await ask(ada);
  assert.deepEqual([status, first.paid], [200, "0.002 MEC went on your tab"]);
  assert.match(first.svg, /Hello wall/);
  assert.equal((await ask(ada))[1].paid, "Yours already: not charged again");
  assert.equal((await ask(ada, " Hello \n wall "))[1].paid, "Yours already: not charged again");
  await ask(ada, "Hello wall", "night");
  assert.equal(tab.charged.length, 2);
  // Somebody with the same name is somebody else.
  assert.equal((await ask(await signUp("Ada")))[1].paid, "0.002 MEC went on your tab");
});

test("a poster whose money was given back is not handed out again", async () => {
  const ada = await signUp("Ada");
  await ask(ada);
  tab.givenBack = true;
  const [status, { error, svg }] = await ask(ada);
  assert.deepEqual([status, svg], [402, undefined]);
  assert.match(error, /You had your money back for this poster/);
  assert.equal((await ask(ada, "Another one"))[0], 200);
  tab.givenBack = false;
});

test("Pro covers posters; when its month could not be paid, nothing else is charged instead", async () => {
  const eve = await signUp("Eve");
  const [before, was] = [tab.charged.length, tab.pro];
  tab.pro = ok({ active: true, connection: { state: "active" }, reason: null });
  assert.equal((await ask(eve))[1].paid, "Part of Pro");
  tab.pro = ok({ active: false, connection: { state: "blocked" }, reason: { code: "OVERDUE", message: "A charge in Tab is overdue. Settle it there to go on." } });
  assert.deepEqual(await ask(eve), [402, { error: "A charge in Tab is overdue. Settle it there to go on." }]);
  tab.pro = no("CHAIN_READ_FAILED", "the node said 502");
  const [status, { error }] = await ask(eve);
  assert.equal(status, 503);
  assert.match(error, /Ask for the same poster again/);
  assert.equal(tab.charged.length, before);
  tab.pro = was;
});

test("a refusal the customer can put right is theirs to read; any other stays in the log", async () => {
  const ada = await signUp("Ada");
  tab.refusal = no("CAP_USED", "The amount you approved is used up. Approve it again to go on.", true);
  assert.deepEqual(await ask(ada), [402, { error: "The amount you approved is used up. Approve it again to go on." }]);
  tab.refusal = no("OPERATOR_OUT_OF_GAS", "the operator holds 3 umec");
  assert.doesNotMatch((await ask(ada))[1].error, /operator/);
  tab.refusal = undefined;
});

test("only who is signed in can buy, and only from this shop's own pages", async () => {
  assert.equal((await ask(undefined))[0], 401);
  const ada = await signUp("Ada");
  const forged = `customer=${Buffer.from(JSON.stringify({ id: "somebody", name: "Ada" })).toString("base64url")}.${ada.split(".")[1]}`;
  assert.equal((await ask(forged))[0], 401);
  assert.equal(createSessions({ secret: "b".repeat(64), secure: true }).customerOf({ headers: { cookie: ada } }), null);
  assert.equal((await call("/posters", { method: "POST", cookie: ada, origin: "https://evil.example", body: { words: "a", style: "sea" } })).status, 403);
  assert.equal((await call("/tab/connect", { method: "POST", cookie: ada, origin: "https://evil.example", body: {} })).status, 403);
  assert.equal((await call("/tab/status")).status, 401);
  assert.match((await call("/sign-out", { method: "POST", cookie: ada })).headers.get("set-cookie"), /customer=; .*Max-Age=0; Secure/);
});

test("what cannot be printed is refused before anything is charged", async () => {
  const ada = await signUp("Ada");
  const before = tab.charged.length;
  for (const [words, style, said] of [["  ", "sea", /few words/], ["x".repeat(MAX_WORDS + 1), "sea", /At most/], ["a", "constructor", /Pick one of/], [7, "sea", /send words/]]) {
    const [status, { error }] = await ask(ada, words, style);
    assert.equal(status, 400);
    assert.match(error, said);
  }
  assert.equal((await call("/posters", { method: "POST", cookie: ada, body: "{" })).status, 400);
  assert.equal((await call("/posters", { method: "POST", cookie: ada, body: "null" })).status, 400);
  assert.equal((await call("/posters", { method: "POST", cookie: ada, body: "x".repeat(9_000) })).status, 400);
  assert.equal(tab.charged.length, before);
});

test("what people type is text on the page and on the poster, never markup", async () => {
  const page = await (await call("/", { cookie: await signUp('<b>"Ada"</b>') })).text();
  assert.match(page, /You are &#60;b&#62;&#34;Ada&#34;&#60;\/b&#62;\./);
  assert.doesNotMatch(poster({ words: "</text><script>x</script>", style: "sea" }).svg, /<script>/);
  assert.match(await (await call("/")).text(), /Your name/);
  const { headers } = await call("/");
  assert.match(headers.get("content-security-policy"), /default-src 'none'; script-src 'self'/);
  assert.equal((await call("/shop.css")).headers.get("content-type"), "text/css; charset=utf-8");
  assert.match(await (await call("/tab/button.js")).text(), /pay-with-tab/);
  assert.equal((await call("/.env")).status, 404);
  assert.equal((await call("/server.mjs")).status, 404);
});

test("long words shrink to fit the paper", () => {
  const sizeOf = (words) => Number(/font-size="(\d+)"/.exec(poster({ words, style: "sea" }).svg)[1]);
  assert.equal(sizeOf("Hi"), 150);
  assert.ok(sizeOf("x".repeat(MAX_WORDS)) * MAX_WORDS * 0.62 <= 820);
  assert.ok(sizeOf(Array(27).fill("ab").join(" ")) > 60);
});
