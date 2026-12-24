/**
 * What survives a gateway that is killed: real processes, killed with SIGKILL
 * at the moments that hurt most and started again on the same data directory.
 *
 * The rule under test, from the caller's side: a call answered with a result is
 * on the tab exactly once after the next start, and a call that was not
 * answered is there at most once and only if the service did the work. The
 * chain and the services live in this process (`fixtures/gateway-process.mjs`
 * reaches them over IPC), so they keep their state when the gateway dies.
 */

import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { readdirSync } from "node:fs";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { SERVICES, tempDir, world } from "./helpers.mjs";

const PROCESS = fileURLToPath(new URL("fixtures/gateway-process.mjs", import.meta.url));

const running = new Set();
after(() => {
  for (const child of running) child.kill("SIGKILL");
});

/** The chain, the people, and a way to start and kill gateways on one data directory. */
async function stage() {
  const w = await world({ time: Math.floor(Date.now() / 1000), limit: 1_000_000_000n });
  const dataDir = tempDir();
  const signing = w.chain.signer(w.operator.address);
  const s = {
    ...w,
    dataDir,
    /** Nonces the services did the work for, in order. */
    delivered: [],
    /** Replaced by a test to hold or fail the work, or a transaction. */
    onDeliver: async () => ({ status: 200, body: "{}" }),
    onExecute: async (run) => run(),
  };
  const asks = {
    blockTimeMs: () => w.chain.time * 1000,
    deliver: async (serviceId, tool, body) => {
      const answer = await s.onDeliver(serviceId, tool, body);
      if (answer.status < 400) s.delivered.push(JSON.parse(body).nonce);
      return answer;
    },
  };
  /** Starts a gateway process and resolves once it listens. It records only when told to by a short `flushIntervalMs`. */
  s.start = async ({ flushIntervalMs = 60_000, flushMaxItems = 50 } = {}) => {
    const child = fork(PROCESS, { serialization: "advanced", stdio: ["ignore", "ignore", "pipe", "ipc"] });
    running.add(child);
    const log = [];
    child.stderr.on("data", (chunk) => log.push(String(chunk)));
    const reply = (message) => {
      if (child.connected) child.send(message, () => undefined);
    };
    let listening;
    const port = new Promise((resolve) => (listening = resolve));
    child.on("message", async (message) => {
      if (message.type === "listening") return listening(message.port);
      const { id, method, args } = message;
      const value =
        method === "executeContract"
          ? await s.onExecute(() => signing.executeContract(...args, { onHash: (hash) => reply({ type: "hash", id, hash }) }))
          : await (asks[method] ?? ((...rest) => w.chain[method](...rest)))(...args);
      reply({ type: "answer", id, value });
    });
    const died = once(child, "exit");
    child.send({ type: "start", network: w.chain.config.network, book: w.chain.book, registry: w.chain.registry, operator: w.operator.address, services: SERVICES, dataDir, flushIntervalMs, flushMaxItems });
    const base = `http://127.0.0.1:${await Promise.race([port, died.then(() => assert.fail(`the gateway ended at start: ${log.join("")}`))])}`;
    return {
      log: () => log.join("").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line)),
      status: async () => (await fetch(`${base}/status`)).json(),
      /** One signed call: its nonce, and the status it was answered with, or `null` when no answer came. */
      call: async (headers) => {
        headers ??= await w.signed();
        const nonce = headers["Tab-Claim-Nonce"];
        const answer = await fetch(`${base}/tab.demo.a/meter/quote.generate`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ nonce }) })
          .then(async (response) => ({ status: response.status, body: await response.json() }))
          .catch(() => ({ status: null, body: null }));
        return { nonce, headers, ...answer };
      },
      kill: async (signal = "SIGKILL") => {
        child.kill(signal);
        const [code] = await died;
        running.delete(child);
        return code;
      },
    };
  };
  /** The nonces the book recorded, in order, each as often as it was recorded. */
  s.billed = () => w.chain.txs.flatMap((tx) => tx.events.filter((event) => event.type === "wasm-tab_delivery_recorded").map((event) => event.attributes.find((a) => a.key === "nonce")?.value));
  /** The journal's files on disk. */
  s.left = () => readdirSync(dataDir).filter((name) => name.startsWith("unbilled-"));
  return s;
}

const until = async (check, what) => {
  for (let i = 0; i < 400; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`never happened: ${what}`);
};

/** Starts a gateway that records at once, waits until it has nothing left to record, and stops it. */
async function restartAndRecord(s) {
  const next = await s.start({ flushIntervalMs: 20 });
  await until(async () => (await next.status()).queued === 0, "the queue empties");
  const status = await next.status();
  assert.equal(await next.kill("SIGTERM"), 0);
  return { status, log: next.log() };
}

const duplicates = (list) => list.filter((entry, index) => list.indexOf(entry) !== index);

test("killed under load as answers leave: every answered call is billed once after the restart, and no call twice", async () => {
  const s = await stage();
  for (let round = 0; round < 8; round += 1) {
    const first = await s.start();
    const headers = [];
    for (let i = 0; i < 12; i += 1) headers.push(await s.signed());
    // The first answer, then a later one each round: the wave of answers breaks at another place every time.
    let left = 1 + round;
    let kill;
    const now = new Promise((resolve) => (kill = resolve));
    const calls = headers.map((h) =>
      first.call(h).then((answer) => {
        if (answer.status === 200 && --left === 0) kill();
        return answer;
      }),
    );
    await Promise.race([now, Promise.all(calls)]);
    await first.kill();
    const answered = (await Promise.all(calls)).filter((answer) => answer.status === 200).map((answer) => answer.nonce);

    const { status } = await restartAndRecord(s);
    const billed = s.billed();
    assert.ok(answered.length > 0);
    assert.deepEqual(answered.filter((nonce) => !billed.includes(nonce)), [], `round ${round}: calls whose result the caller has and the tab does not`);
    assert.deepEqual(duplicates(billed), []);
    assert.deepEqual(billed.filter((nonce) => !s.delivered.includes(nonce)), [], "nothing is billed that the service did not deliver");
    assert.deepEqual(status.unrecorded, []);
  }
  assert.deepEqual(s.left(), [], "no file is left once everything is recorded");
});

test("killed while the service works: nothing is billed, and the same signed call can be made again", async () => {
  const s = await stage();
  const first = await s.start();
  let working;
  const reached = new Promise((resolve) => (working = resolve));
  s.onDeliver = () => {
    working();
    return new Promise(() => undefined);
  };
  const call = first.call();
  await reached;
  await first.kill();
  const { status, headers, nonce } = await call;
  assert.equal(status, null, "the caller got no answer");

  s.onDeliver = async () => ({ status: 200, body: "{}" });
  const next = await s.start({ flushIntervalMs: 20 });
  assert.equal((await next.status()).queued, 0);
  assert.equal((await next.call(headers)).status, 200);
  await until(() => s.billed().length > 0, "the call is recorded");
  await next.kill();
  assert.deepEqual(s.billed(), [nonce]);
});

test("killed while its transaction is on the way: the calls are billed once, whether it landed or not", async () => {
  for (const lands of [true, false]) {
    const s = await stage();
    let sending;
    const reached = new Promise((resolve) => (sending = resolve));
    s.onExecute = async (run) => {
      if (lands) await run();
      sending();
      return new Promise(() => undefined);
    };
    const first = await s.start({ flushMaxItems: 3 });
    const calls = [];
    for (let i = 0; i < 3; i += 1) calls.push(await first.call());
    await reached;
    await first.kill();

    s.onExecute = async (run) => run();
    const { status } = await restartAndRecord(s);
    assert.deepEqual(s.billed(), calls.map((call) => call.nonce), lands ? "landed" : "never sent");
    assert.deepEqual(status.unrecorded, []);
    assert.deepEqual(s.left(), []);
  }
});

test("a transaction that lands after the restart took its calls over: the second copy records nothing and nobody is told the calls were lost", async () => {
  const s = await stage();
  let land;
  s.onExecute = (run) =>
    new Promise(() => {
      land = run;
    });
  const first = await s.start({ flushMaxItems: 2 });
  const calls = [await first.call(), await first.call()];
  await until(() => land !== undefined, "the first transaction is sent");
  await first.kill();

  let copies = 0;
  s.onExecute = async (run) => {
    if (copies++ === 0) await land();
    return run();
  };
  const { status, log } = await restartAndRecord(s);
  assert.equal(copies, 1);
  assert.deepEqual(s.billed(), calls.map((call) => call.nonce));
  assert.deepEqual(status.unrecorded, []);
  assert.deepEqual(log.filter((line) => line.event === "already_recorded").map((line) => line.items), [2]);
  assert.deepEqual(log.filter((line) => line.event === "delivery_unrecorded"), []);
});

test("told to stop with a call still being served: it is answered, recorded and leaves nothing on disk", async () => {
  const s = await stage();
  let finish;
  s.onDeliver = () => new Promise((resolve) => (finish = () => resolve({ status: 200, body: "{}" })));
  const first = await s.start();
  const call = first.call();
  await until(() => finish !== undefined, "the service is working");
  const stopped = first.kill("SIGTERM");
  await until(() => first.log().some((line) => line.event === "stopping"), "it stops");
  finish();
  assert.equal((await call).status, 200);
  assert.equal(await stopped, 0);
  assert.deepEqual(s.billed(), [(await call).nonce]);
  assert.deepEqual(s.left(), []);
  assert.deepEqual(first.log().filter((line) => line.level === "error"), []);
});
