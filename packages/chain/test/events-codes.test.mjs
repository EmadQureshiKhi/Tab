import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  deliveryRecorded,
  deliveryRejected,
  eventsNamed,
  prepaid,
  readTabEvents,
  REJECT_CODES,
  settled,
  TAB_EVENTS,
  tabEventType,
} from "../dist/index.js";

const BOOK = "me1tflrngnw4p7846nqgrksmuzn58gmjj69t8jyys4xng47ljglxk3ql7w59h";
const FORGER = "me1az3rkg3xum0s27d9kt59cf88sws85kw05jmu4v33vk4tfc7ak7ssamuwyj";

/** A wasm event as wasmd emits it: the contract address, then the listed attributes. */
const wasmEvent = (name, contract, values) => ({
  type: tabEventType(name),
  attributes: [
    { key: "_contract_address", value: contract },
    ...TAB_EVENTS[name].attributes.map((key) => ({ key, value: values[key] ?? "none" })),
  ],
});

test("the event table matches EVENTS.md: every heading, emitter and attribute, in order", () => {
  const text = readFileSync(new URL("../../../contracts/EVENTS.md", import.meta.url), "utf8");
  const sections = text.split(/^## /m).slice(1);
  assert.equal(Object.keys(TAB_EVENTS).length, sections.length);
  for (const section of sections) {
    const name = /^`tab_([a-z_]+)`/.exec(section)[1];
    const attributes = [...section.matchAll(/^\| `([a-z_]+)` \|/gm)].map((match) => match[1]);
    assert.deepEqual([...TAB_EVENTS[name].attributes], attributes, name);
  }
});

test("the reject codes match codes.rs: numbers, names and check order", () => {
  const rust = readFileSync(new URL("../../../contracts/packages/tab-types/src/codes.rs", import.meta.url), "utf8");
  const numbers = new Map([...rust.matchAll(/^\s{4}([A-Z][A-Za-z]+) = (\d+),$/gm)].map((m) => [m[1], Number(m[2])]));
  const names = new Map([...rust.matchAll(/RejectCode::([A-Z][A-Za-z]+) => "([a-z_]+)",/g)].map((m) => [m[1], m[2]]));
  assert.equal(REJECT_CODES.length, numbers.size);
  for (const [variant, number] of numbers) assert.equal(REJECT_CODES[number - 1].reason, names.get(variant));
  REJECT_CODES.forEach((row, index) => assert.equal(row.code, index + 1));
});

test("only events from trusted contracts are read; a forged one is ignored", () => {
  const values = { ref: "ref-1", payer: "me1payer", service_id: "tab.demo.a", denom: "umec", amount: "100", fee: "0" };
  const { events, problems } = readTabEvents(
    [
      { type: "message", attributes: [{ key: "action", value: "/cosmwasm.wasm.v1.MsgExecuteContract" }] },
      wasmEvent("prepaid", FORGER, { ...values, amount: "999999" }),
      wasmEvent("prepaid", BOOK, values),
      { type: "wasm-tab_prepaid", attributes: [{ key: "ref", value: "no contract address" }] },
    ],
    [BOOK],
  );
  assert.equal(problems.length, 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].contract, BOOK);
  assert.equal(prepaid(eventsNamed(events, "prepaid")[0]).amount, 100n);
});

test("`none` reads as null and a missing attribute is a problem, not an empty value", () => {
  const ok = wasmEvent("delivery_rejected", BOOK, { index: "0", code: "20", reason: "limit_exceeded" });
  const broken = { type: "wasm-tab_settled", attributes: [{ key: "_contract_address", value: BOOK }, { key: "did", value: "1" }] };
  const unknown = { type: "wasm-tab_brand_new", attributes: [{ key: "_contract_address", value: BOOK }] };
  const { events, problems } = readTabEvents([ok, broken, unknown], [BOOK]);
  assert.equal(events.length, 1);
  const rejected = deliveryRejected(events[0]);
  assert.deepEqual(rejected, { contract: BOOK, index: 0, code: 20, reason: "limit_exceeded", agent: null, serviceId: null });
  assert.equal(problems.length, 2);
  assert.match(problems[0].problem, /missing service_id/);
  assert.match(problems[1].problem, /not an event this package knows/);
});

test("a batch yields every delivery, typed", () => {
  const recorded = (index, seq) =>
    wasmEvent("delivery_recorded", BOOK, {
      index: String(index),
      did: "1000000000001",
      agent: "me1agent",
      service_id: "tab.demo.a",
      denom: "umec",
      seq: String(seq),
      tool: "verify",
      units: "3",
      unit_price: "100000",
      amount: "300000",
      from_prepaid: "0",
      nonce: "1797200000123",
      claim_hash: "ab".repeat(32),
    });
  const { events } = readTabEvents([recorded(0, 7), recorded(1, 8)], [BOOK]);
  const typed = eventsNamed(events, "delivery_recorded").map(deliveryRecorded);
  assert.deepEqual(typed.map((d) => d.seq), [7n, 8n]);
  assert.equal(typed[1].amount, 300_000n);
  assert.equal(typed[1].nonce, 1_797_200_000_123n);
  assert.equal(typed[0].claimHash, "ab".repeat(32));
});

test("settled reads its booleans and amounts strictly", () => {
  const base = {
    did: "1",
    service_id: "tab.demo.a",
    denom: "umec",
    from_seq: "1",
    through_seq: "4",
    due: "400",
    to_service: "398",
    fee: "2",
    to_vault: "0",
    to_prepaid: "0",
    on_time: "true",
    payer: "me1payer",
  };
  const read = (values) => settled(readTabEvents([wasmEvent("settled", BOOK, values)], [BOOK]).events[0]);
  const good = read(base);
  assert.equal(good.onTime, true);
  assert.equal(good.throughSeq, 4n);
  assert.equal(read({ ...base, on_time: "false" }).onTime, false);
  assert.throws(() => read({ ...base, on_time: "yes" }), /boolean/);
  assert.throws(() => read({ ...base, due: "-1" }), /whole number/);
  assert.throws(() => read({ ...base, payer: "none" }), /is none/);
  const rejected = (index) =>
    deliveryRejected(readTabEvents([wasmEvent("delivery_rejected", BOOK, { index, code: "1", reason: "agent_unknown" })], [BOOK]).events[0]);
  assert.throws(() => rejected("9007199254740993"), /2\^53/);
});
