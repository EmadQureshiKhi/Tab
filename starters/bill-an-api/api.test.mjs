/** Your API without the network: `billed` is a stand-in that lets a call through or refuses it. */

import assert from "node:assert/strict";
import { after, test } from "node:test";

import { createApi } from "./api.mjs";
import { tools } from "./tools.mjs";

const servers = [];
after(() => servers.forEach((server) => server.close()));

async function start(billed = (request, response, next) => next()) {
  const server = createApi({ billed, tools });
  servers.push(server);
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  return async (path, body, method = "POST") => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, ...(body === undefined ? {} : { body }) });
    return [response.status, await response.json()];
  };
}

test("a call that can be charged gets its answer", async () => {
  const call = await start();
  assert.deepEqual(await call("/meter/forecast", '{"city":" Nairobi "}'), [200, { city: "Nairobi", forecast: "sunny", high: 27 }]);
});

test("a call that cannot be charged never reaches a tool", async () => {
  const call = await start((request, response) => {
    response.writeHead(402, { "content-type": "application/json" });
    response.end('{"error":"no credit left"}');
  });
  assert.deepEqual(await call("/meter/forecast", '{"city":"Nairobi"}'), [402, { error: "no credit left" }]);
});

test("what the caller got wrong is a 400, which is not charged for", async () => {
  const call = await start();
  for (const body of ["{}", "not json", "[]", '"Nairobi"']) assert.equal((await call("/meter/forecast", body))[0], 400, body);
  assert.equal((await call("/meter/forecast", JSON.stringify({ city: "x".repeat(70_000) })))[0], 400);
});

test("anything but a tool is a 404, and billing is not asked", async () => {
  const call = await start(() => assert.fail("nothing to charge for"));
  for (const path of ["/", "//", "/meter/", "/meter/unknown", "/meter/toString", "/meter/forecast/extra"]) assert.equal((await call(path, "{}"))[0], 404, path);
  assert.equal((await call("/meter/forecast", undefined, "GET"))[0], 404);
  assert.deepEqual(await call("/health", undefined, "GET"), [200, { ok: true }]);
});
