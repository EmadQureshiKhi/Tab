import assert from "node:assert/strict";
import test from "node:test";

import { BinaryWriter } from "cosmjs-types/binary";

import {
  blockTimes,
  HEIGHT_UNAVAILABLE,
  latestBlock,
  positionedTabEvents,
  queryClientAtHeight,
  searchContractTxs,
  smartQueryAtHeight,
  TAB_EVENTS,
  tabEventType,
  TabBookContractQueryClient,
  websocketUrl,
} from "../dist/index.js";

const BOOK = "me1tflrngnw4p7846nqgrksmuzn58gmjj69t8jyys4xng47ljglxk3ql7w59h";
const OTHER = "me1az3rkg3xum0s27d9kt59cf88sws85kw05jmu4v33vk4tfc7ak7ssamuwyj";
const noRetry = { attempts: 1 };

const wasmEvent = (name, contract, values = {}) => ({
  type: tabEventType(name),
  attributes: [
    { key: "_contract_address", value: contract },
    ...TAB_EVENTS[name].attributes.map((key) => ({ key, value: values[key] ?? "none" })),
  ],
});

const hashOf = (n) => Uint8Array.from({ length: 32 }, (_, i) => (i === 31 ? n : 0));

test("searchContractTxs pages to the node's total, bounds the range and sorts by position", async () => {
  const queries = [];
  const all = Array.from({ length: 230 }, (_, n) => ({
    hash: hashOf(n % 256),
    height: 100 + Math.floor(n / 3),
    index: n % 3,
    result: { code: n === 5 ? 7 : 0, events: [] },
  })).reverse();
  const comet = {
    txSearch: async ({ query, page, per_page }) => {
      queries.push({ query, page, per_page });
      return { totalCount: all.length, txs: all.slice((page - 1) * per_page, page * per_page) };
    },
  };
  const found = await searchContractTxs(comet, BOOK, 100, 200, noRetry);
  assert.ok(found.ok);
  assert.equal(found.value.length, 230);
  assert.deepEqual(queries.map((q) => q.page), [1, 2, 3]);
  assert.equal(queries[0].query, `execute._contract_address='${BOOK}' AND tx.height>=100 AND tx.height<=200`);
  assert.equal(found.value[0].height, 100);
  assert.equal(found.value[0].index, 0);
  assert.equal(found.value[5].code, 7);
  assert.match(found.value[0].hash, /^[0-9A-F]{64}$/);

  assert.equal((await searchContractTxs(comet, BOOK, 10, 5, noRetry)).ok, false);
  assert.equal((await searchContractTxs(comet, BOOK, 1, 20_000, noRetry)).ok, false);
  assert.equal((await searchContractTxs(comet, "cosmos1xyz", 1, 2, noRetry)).ok, false);
});

test("searchContractTxs refuses a short answer instead of a partial list", async () => {
  const comet = { txSearch: async ({ page }) => ({ totalCount: 5, txs: page === 1 ? [{ hash: hashOf(1), height: 3, index: 0, result: { code: 0, events: [] } }] : [] }) };
  const found = await searchContractTxs(comet, BOOK, 1, 9, noRetry);
  assert.equal(found.ok, false);
  assert.equal(found.error.code, "MALFORMED_RESPONSE");
});

test("blockTimes walks pages of twenty and names a missing block", async () => {
  const calls = [];
  const meta = (height) => ({ header: { height, time: new Date(1_800_000_000_000 + height * 5_120) } });
  const comet = {
    blockchain: async (min, max) => {
      calls.push([min, max]);
      const metas = [];
      for (let h = max; h >= min; h -= 1) if (h !== 77) metas.push(meta(h));
      return { lastHeight: 1000, blockMetas: metas };
    },
  };
  const times = await blockTimes(comet, 10, 50, noRetry);
  assert.ok(times.ok);
  assert.equal(times.value.size, 41);
  assert.equal(times.value.get(10), Math.floor((1_800_000_000_000 + 10 * 5_120) / 1000));
  assert.deepEqual(calls, [[31, 50], [11, 30], [10, 10]]);
  const missing = await blockTimes(comet, 70, 80, noRetry);
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, HEIGHT_UNAVAILABLE);
});

test("latestBlock reads the head and its time in seconds", async () => {
  const comet = { status: async () => ({ syncInfo: { latestBlockHeight: 42, latestBlockTime: new Date(1_800_000_000_999) } }) };
  assert.deepEqual(await latestBlock(comet, noRetry), { ok: true, value: { height: 42, time: 1_800_000_000 } });
});

test("positionedTabEvents keeps each event's index in the whole transaction and ignores untrusted emitters", () => {
  const events = [
    { type: "message", attributes: [] },
    wasmEvent("owner_registered", BOOK, { did: "did:me:1", owner: OTHER }),
    wasmEvent("owner_registered", OTHER, { did: "did:me:forged", owner: OTHER }),
    { type: "wasm-tab_owner_registered", attributes: [{ key: "_contract_address", value: BOOK }] },
    wasmEvent("frozen", BOOK, { did: "did:me:1", by: OTHER }),
  ];
  const read = positionedTabEvents(events, [BOOK]);
  assert.deepEqual(read.events.map((e) => [e.eventIndex, e.event.name]), [[1, "owner_registered"], [4, "frozen"]]);
  assert.equal(read.problems.length, 1);
  assert.equal(read.problems[0].eventIndex, 3);
});

const smartAnswer = (value) => new BinaryWriter().uint32(10).bytes(Buffer.from(JSON.stringify(value), "utf8")).finish();

test("smartQueryAtHeight sends the height and reads the answer; queryClientAtHeight serves the generated clients", async () => {
  const seen = [];
  const comet = {
    abciQuery: async (params) => {
      seen.push(params);
      return { code: 0, value: smartAnswer({ config: true }), codespace: "", info: "" };
    },
  };
  const answer = await smartQueryAtHeight(comet, BOOK, { config: {} }, 77, noRetry);
  assert.deepEqual(answer, { ok: true, value: { config: true } });
  assert.equal(seen[0].height, 77);
  assert.equal(seen[0].path, "/cosmwasm.wasm.v1.Query/SmartContractState");
  const client = new TabBookContractQueryClient(queryClientAtHeight(comet, 80, noRetry), BOOK);
  assert.deepEqual(await client.config(), { config: true });
  assert.equal(seen[1].height, 80);
});

test("smartQueryAtHeight classifies refusals, missing contracts and pruned heights", async () => {
  const answering = (log) => ({ abciQuery: async () => ({ code: 1, log, value: new Uint8Array(), codespace: "wasm", info: "" }) });
  const refused = await smartQueryAtHeight(answering("owner not found: query wasm contract failed"), BOOK, {}, 5, noRetry);
  assert.equal(refused.error.code, "CONTRACT_ERROR");
  assert.equal(refused.error.details.contractMessage, "owner not found");
  const missing = await smartQueryAtHeight(answering("no such contract: address x"), BOOK, {}, 5, noRetry);
  assert.equal(missing.error.code, "CONTRACT_NOT_FOUND");
  const pruned = await smartQueryAtHeight(answering("failed to load state at height 5; version does not exist"), BOOK, {}, 5, noRetry);
  assert.equal(pruned.error.code, HEIGHT_UNAVAILABLE);
  const other = await smartQueryAtHeight(answering("something else"), BOOK, {}, 5, noRetry);
  assert.equal(other.error.code, "QUERY_FAILED");
  const thrown = new TabBookContractQueryClient(queryClientAtHeight(answering("x: query wasm contract failed"), 5, noRetry), BOOK);
  await assert.rejects(() => thrown.config(), /contract refused/);
  assert.equal((await smartQueryAtHeight(answering(""), BOOK, {}, 0, noRetry)).ok, false);
});

test("websocketUrl maps an RPC base to its websocket", () => {
  assert.deepEqual(websocketUrl("https://rpc.example/"), { ok: true, value: "wss://rpc.example/websocket" });
  assert.deepEqual(websocketUrl("http://10.0.0.1:26657"), { ok: true, value: "ws://10.0.0.1:26657/websocket" });
  assert.deepEqual(websocketUrl("wss://rpc.example/websocket"), { ok: true, value: "wss://rpc.example/websocket" });
  assert.equal(websocketUrl("ftp://x").ok, false);
});
