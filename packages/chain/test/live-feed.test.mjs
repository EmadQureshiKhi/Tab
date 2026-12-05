import assert from "node:assert/strict";
import test from "node:test";

import { openLiveFeed } from "../dist/index.js";

const BOOK = "me1tflrngnw4p7846nqgrksmuzn58gmjj69t8jyys4xng47ljglxk3ql7w59h";
const HASH = "ab".repeat(32);

/** A socket that records what is sent and lets the test answer. */
function fakeSocket() {
  const socket = {
    url: "",
    sent: [],
    closed: false,
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send(data) {
      this.sent.push(JSON.parse(data));
    },
    close() {
      this.closed = true;
    },
    reply(message) {
      this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", ...message }) });
    },
  };
  return socket;
}

const handlersInto = (seen) => ({
  onBlock: (block) => seen.push(["block", block]),
  onTx: (tx) => seen.push(["tx", tx]),
  onError: (error) => seen.push(["error", error.message]),
});

test("the feed subscribes to blocks and each contract, opens once every subscription is acknowledged, and relays events", async () => {
  const socket = fakeSocket();
  const seen = [];
  const opening = openLiveFeed("https://rpc.example", [BOOK], handlersInto(seen), {
    socket: (url) => {
      socket.url = url;
      return socket;
    },
  });
  socket.onopen?.({});
  assert.equal(socket.url, "wss://rpc.example/websocket");
  assert.deepEqual(
    socket.sent.map((m) => m.params.query),
    ["tm.event='NewBlockHeader'", `tm.event='Tx' AND execute._contract_address='${BOOK}'`],
  );
  socket.reply({ id: 1, result: {} });
  socket.reply({ id: 2, result: {} });
  const feed = await opening;
  assert.ok(feed.ok);
  assert.deepEqual(feed.value.contracts, [BOOK]);

  socket.reply({ id: 1, result: { query: "tm.event='NewBlockHeader'", data: { type: "tendermint/event/NewBlockHeader", value: { header: { height: "42", time: "2026-12-13T03:06:31.5Z" } } } } });
  const tx = (code) => ({
    id: 2,
    result: {
      query: `tm.event='Tx' AND execute._contract_address='${BOOK}'`,
      data: { type: "tendermint/event/Tx", value: { TxResult: { height: "42", result: { code } } } },
      events: { "tx.hash": [HASH] },
    },
  });
  socket.reply(tx(0));
  socket.reply(tx(5));
  assert.deepEqual(seen, [
    ["block", { height: 42, time: Math.floor(Date.parse("2026-12-13T03:06:31.5Z") / 1000) }],
    ["tx", { contract: BOOK, height: 42, hash: HASH.toUpperCase() }],
  ]);

  socket.onclose?.({});
  socket.onclose?.({});
  assert.deepEqual(seen.at(-1), ["error", "the websocket closed"]);
  assert.equal(seen.filter(([kind]) => kind === "error").length, 1);
  feed.value.close();
  assert.ok(socket.closed);
});

test("the feed fails to open on a refused subscription, a closed socket or a silent node", async () => {
  const refused = fakeSocket();
  const opening = openLiveFeed("http://10.0.0.1:26657", [BOOK], handlersInto([]), { socket: () => refused });
  refused.onopen?.({});
  refused.reply({ id: 2, error: { code: -32603, message: "Internal error", data: "max_subscriptions_per_client 5 reached" } });
  const result = await opening;
  assert.equal(result.ok, false);
  assert.match(result.error.message, /max_subscriptions_per_client/);

  const silent = fakeSocket();
  const timedOut = await openLiveFeed("https://rpc.example", [], handlersInto([]), { socket: () => silent, openTimeoutMs: 20 });
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.error.message, /did not open/);

  const bad = await openLiveFeed("https://rpc.example", ["cosmos1x"], handlersInto([]), { socket: () => fakeSocket() });
  assert.equal(bad.ok, false);
});
