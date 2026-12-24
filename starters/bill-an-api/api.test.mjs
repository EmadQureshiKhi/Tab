/** Your API without the network: `billed` is a stand-in that lets a call through or refuses it. */

import assert from "node:assert/strict";
import { connect } from "node:net";
import { after, test } from "node:test";

import { createApi } from "./api.mjs";
import { tools } from "./tools.mjs";

const servers = [];
after(() => servers.forEach((server) => server.close()));

async function start(billed = (request, response, next) => next()) {
  const server = createApi({ billed, tools });
  servers.push(server);
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  const { port } = server.address();
  const call = async (path, body, method = "POST") => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, ...(body === undefined ? {} : { body }) });
    return [response.status, await response.json()];
  };
  /** Sends the text as it is, and gives the status line; `hangUp` leaves without waiting for it. */
  call.raw = (text, { hangUp = false } = {}) =>
    new Promise((done, failed) => {
      let got = "";
      const socket = connect(port, "127.0.0.1", () => socket.write(text, () => hangUp && socket.destroy()));
      socket.on("data", (chunk) => (got += chunk)).on("error", failed).on("close", () => done(got.split("\r\n")[0]));
    });
  return call;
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

test("the body is there before billing is asked, so a slow or broken upload costs nobody anything", async () => {
  let asked = 0;
  const call = await start((request, response, next) => {
    asked += 1;
    assert.equal(request.complete, true);
    next();
  });
  assert.equal((await call("/meter/forecast", "not json"))[0], 400);
  await call.raw("POST /meter/forecast HTTP/1.1\r\nHost: x\r\nContent-Length: 20\r\n\r\n{", { hangUp: true });
  assert.equal(asked, 0);
  assert.equal((await call("/meter/forecast", '{"city":"Nairobi"}'))[0], 200);
  assert.equal(asked, 1);
});

test("a request for what is no address is a 404 like any other, and the server goes on", async () => {
  const call = await start(() => assert.fail("nothing to charge for"));
  for (const target of ["//", "//x:99999", "http://x:99999/meter/forecast", "*", "/meter/%"]) {
    assert.equal(await call.raw(`POST ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{}`), "HTTP/1.1 404 Not Found", target);
  }
  assert.equal((await call("/health", undefined, "GET"))[0], 200);
});

test("anything but a tool is a 404, and billing is not asked", async () => {
  const call = await start(() => assert.fail("nothing to charge for"));
  for (const path of ["/", "//", "/meter/", "/meter/unknown", "/meter/toString", "/meter/forecast/extra"]) assert.equal((await call(path, "{}"))[0], 404, path);
  assert.equal((await call("/meter/forecast", undefined, "GET"))[0], 404);
  assert.deepEqual(await call("/health", undefined, "GET"), [200, { ok: true }]);
});
