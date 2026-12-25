/**
 * The servers printed in the README and the docs, run as they are printed: each
 * is cut out of its page, started as a program of its own, and sent what the
 * internet sends. Only the port and the place of the SDK are changed.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const SDK = new URL("../dist/index.js", import.meta.url).href;
const PAGES = { README: at("../README.md"), "webhooks.mdx": at("../../../apps/docs/content/docs/kit/webhooks.mdx"), "bill-your-api.mdx": at("../../../apps/docs/content/docs/services/bill-your-api.mdx") };
const SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";

/** The one sample on the page that is a server and names `uses`. */
function sampleOf(page, uses) {
  const found = [...readFileSync(PAGES[page], "utf8").matchAll(/```(?:js|ts)\n(.*?)```/gs)].map(([, code]) => code).filter((code) => code.includes("createServer(") && code.includes(uses));
  assert.equal(found.length, 1, `${page} prints one server that uses ${uses}`);
  return found[0];
}

/** Starts the sample with `before` in front of it. */
async function start(t, code, { sdk = SDK, before = "" } = {}) {
  const folder = mkdtempSync(join(tmpdir(), "tab-sample-"));
  const file = join(folder, "sample.mjs");
  const listening = /\.listen\(8080\);/;
  assert.match(code, listening);
  writeFileSync(file, `${before}\n${code.replace('"@trytabai/sdk"', JSON.stringify(sdk)).replace(listening, ".listen(0, '127.0.0.1', function () { console.log(this.address().port); });")}`);
  const child = spawn(process.execPath, [file], { env: { ...process.env, TAB_WEBHOOK_SECRET: SECRET }, stdio: ["ignore", "pipe", "pipe"] });
  let errors = "";
  let printed = "";
  child.stderr.on("data", (chunk) => (errors += chunk));
  child.stdout.on("data", (chunk) => (printed += chunk));
  t.after(() => {
    child.kill("SIGKILL");
    rmSync(folder, { recursive: true, force: true });
  });
  const port = await new Promise((resolve, reject) => {
    child.stdout.once("data", (chunk) => resolve(Number(String(chunk))));
    child.once("exit", () => reject(new Error(`the sample ended: ${errors}`)));
  });
  return {
    url: `http://127.0.0.1:${port}`,
    /** Sends the text as it is, and gives the status line; `hangUp` leaves without waiting for it. */
    raw: (text, { hangUp = false } = {}) =>
      new Promise((done) => {
        let got = "";
        const socket = connect(port, "127.0.0.1", () => socket.write(text, () => hangUp && socket.destroy()));
        socket.on("data", (chunk) => (got += chunk)).on("error", () => {}).on("close", () => done(got.split("\r\n")[0]));
      }),
    alive: () => assert.equal(child.exitCode, null, errors),
    printed: () => printed,
  };
}

const message = (body) => {
  const time = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", Buffer.from(SECRET.slice(6), "base64")).update(`msg_1.${time}.${body}`).digest("base64");
  return { method: "POST", body, headers: { "webhook-id": "msg_1", "webhook-timestamp": time, "webhook-signature": `v1,${signature}` } };
};

for (const page of ["README", "webhooks.mdx"]) {
  test(`${page}: the webhook receiver takes what is Tab's, and outlives what is not`, async (t) => {
    const server = await start(t, sampleOf(page, "verifyTabWebhook"), { before: 'const queue = async (event) => { if (event.type === "round.failed") throw new Error("the queue is full"); };' });
    const challenge = JSON.stringify({ type: "webhook.challenge", data: { challenge: "abc_DEF-1" } });
    assert.equal(await (await fetch(server.url, { method: "POST", body: challenge })).text(), "abc_DEF-1");
    assert.equal((await fetch(server.url, message('{"type":"round.closed"}'))).status, 204);
    assert.equal((await fetch(server.url, { method: "POST", body: '{"type":"round.closed"}' })).status, 400);
    assert.equal((await fetch(server.url, message('{"type":"round.failed"}'))).status, 500);
    await server.raw("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n{", { hangUp: true });
    await assert.rejects(fetch(server.url, { method: "POST", body: Buffer.alloc(5_000_000, "x") }), "it reads no more than it needs");
    assert.equal((await fetch(server.url, message('{"type":"round.closed"}'))).status, 204);
    server.alive();
  });
}

for (const page of ["README", "bill-your-api.mdx"]) {
  test(`${page}: the server that bills refuses a request for what is no address, and goes on`, async (t) => {
    // The sample as it is, without a chain behind it: every call that names a tool may be billed.
    const stand = `
      import { tabPostPaid } from ${JSON.stringify(SDK)};
      export * from ${JSON.stringify(SDK)};
      export const connectMeService = async ({ serviceId, toolOf, onCharge, onRefused }) => ({ ok: true, value: { drained: async () => {}, plugin: tabPostPaid({
        serviceId, onCharge, onRefused,
        asset: { chainId: "mechain_400-1", denom: "umec", decimals: 8, symbol: "MEC" },
        priceOf: (request) => ({ tool: toolOf(request), units: 1, unitPrice: 1n }),
        tabBook: {},
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        admission: { admit: async () => ({ ok: true, value: { done() {} } }) },
      }) } });`;
    const server = await start(t, sampleOf(page, "connectMeService"), { sdk: `data:text/javascript,${encodeURIComponent(stand)}` });
    for (const target of ["//", "//x:99999", "http://x:99999/meter/forecast", "*"]) {
      assert.match(await server.raw(`POST ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`), /^HTTP\/1\.1 4\d\d /, target);
    }
    assert.equal((await fetch(`${server.url}/meter/forecast`, { method: "POST" })).status, 403);
    // What another process prints may arrive after its answer does.
    const refused = /refused forecast to somebody: METERING_CLAIM_MISSING: /;
    for (let looks = 0; looks < 100 && !refused.test(server.printed()); looks += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.match(server.printed(), refused, "it says who was refused, also when the request names nobody");
    server.alive();
  });
}

test("pay-with-tab.mdx names every reason a charge can be refused for, and no other", async () => {
  const { CONNECT_REASONS } = await import("../dist/connect/reasons.js");
  const page = readFileSync(at("../../../apps/docs/content/docs/kit/pay-with-tab.mdx"), "utf8");
  const table = page.slice(page.indexOf("| Code | When |"), page.indexOf("## The button"));
  assert.deepEqual([...table.matchAll(/`([A-Z_]+)`/g)].map(([, code]) => code).sort(), Object.keys(CONNECT_REASONS).sort());
});
