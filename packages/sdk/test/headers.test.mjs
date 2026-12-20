/**
 * The Tab header contract: the grammar of every value, and the round trip between
 * the formatter the emitting side uses and the parser the client uses.
 *
 * The round trip is the point. Both halves of the wire protocol go through
 * `headers.ts`, so if the format ever changes on one side the assertion here fails
 * rather than a charge being mis-read in production.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CHARGE_RESPONSE_HEADERS,
  CLAIM_REQUEST_HEADERS,
  TAB_HEADER,
  agentRequestHeaders,
  chargedAssetKey,
  formatChargeHeaders,
  formatChargedAsset,
  headerReaderOf,
  parseBaseUnits,
  parseChargeHeaders,
  parseChargedAsset,
  sameChargedAsset,
} from "../dist/http/index.js";
import { TESTNET, meAddress } from "./helpers.mjs";

const AGENT = meAddress(1);
const SERVICE_ID = "tab.demo.a";
const TOOL = "quote";

const block = (overrides = {}) => ({
  amount: 10_000n,
  asset: { chainId: TESTNET, denom: "umec" },
  serviceId: SERVICE_ID,
  tool: TOOL,
  openAmount: 40_000n,
  headroom: 960_000n,
  ...overrides,
});

const wire = (overrides = {}) => ({
  [TAB_HEADER.chargeAmount]: "10000",
  [TAB_HEADER.chargeAsset]: `${TESTNET}:umec`,
  [TAB_HEADER.chargeService]: SERVICE_ID,
  [TAB_HEADER.chargeTool]: TOOL,
  [TAB_HEADER.openAmount]: "40000",
  [TAB_HEADER.headroom]: "960000",
  ...overrides,
});

test("the header names are the published ones", () => {
  assert.deepEqual([...CHARGE_RESPONSE_HEADERS], [
    "Tab-Charge-Amount",
    "Tab-Charge-Asset",
    "Tab-Charge-Service",
    "Tab-Charge-Tool",
    "Tab-Open-Tab",
    "Tab-Headroom",
  ]);
  assert.deepEqual([...CLAIM_REQUEST_HEADERS], [
    "Tab-Claim-Issued-At",
    "Tab-Claim-Nonce",
    "Tab-Claim-Signature",
    "Tab-Claim-Delegate",
    "Tab-Claim-Request-Hash",
  ]);
  assert.equal(TAB_HEADER.agent, "Tab-Agent");
});

test("the charge block round-trips from the formatter through the parser unchanged", () => {
  const formatted = formatChargeHeaders(block());
  assert.equal(formatted.ok, true);
  assert.deepEqual(formatted.value, wire());

  const parsed = parseChargeHeaders(new Headers(formatted.value));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.value, block());

  for (const name of CHARGE_RESPONSE_HEADERS) {
    assert.ok(name in formatted.value, `${name} is missing from the formatted block`);
  }
});

test("amounts beyond exact float range survive the round trip", () => {
  // 2^53 + 1: the first integer a double cannot represent.
  const huge = 9_007_199_254_740_993n;
  const formatted = formatChargeHeaders(block({ openAmount: huge, amount: huge }));
  assert.equal(formatted.ok, true);
  assert.equal(formatted.value[TAB_HEADER.openAmount], "9007199254740993");

  const parsed = parseChargeHeaders(headerReaderOf(formatted.value));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.value.openAmount, huge);
  assert.equal(parsed.value.amount, huge);
  assert.notEqual(Number(huge).toString(), "9007199254740993");
});

test("a response carrying none of the six headers is simply not metered", () => {
  const parsed = parseChargeHeaders(new Headers({ "content-type": "application/json" }));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.value, undefined);
});

test("a partial charge block is an error, not a block with defaults", () => {
  for (const missing of CHARGE_RESPONSE_HEADERS) {
    const headers = wire();
    delete headers[missing];
    const parsed = parseChargeHeaders(new Headers(headers));
    assert.equal(parsed.ok, false, `${missing} was allowed to be absent`);
    assert.equal(parsed.error.code, "CHARGE_HEADERS_INCOMPLETE");
    assert.equal(parsed.error.category, "VALIDATION");
    assert.match(parsed.error.details.missing, new RegExp(missing));
  }
});

test("the base-unit grammar rejects every spelling that would be rounded or coerced", () => {
  for (const bad of ["1e6", "1.0", "1_000", "+1", "-1", "0x10", "1,000", "", "   ", "10 000", "NaN"]) {
    const parsed = parseChargeHeaders(new Headers(wire({ [TAB_HEADER.chargeAmount]: bad })));
    assert.equal(parsed.ok, false, `\`${bad}\` was accepted as an amount`);
    const expected = bad.trim().length === 0 ? "CHARGE_HEADERS_INCOMPLETE" : "CHARGE_AMOUNT_INVALID";
    assert.equal(parsed.error.code, expected);
  }

  const zero = parseChargeHeaders(new Headers(wire({ [TAB_HEADER.chargeAmount]: "0" })));
  assert.equal(zero.ok, true);
  assert.equal(zero.value.amount, 0n);

  const leadingZeros = parseBaseUnits("007", "X", "X_INVALID");
  assert.equal(leadingZeros.ok, true);
  assert.equal(leadingZeros.value, 7n);
});

test("the asset header is a chain id, a colon, and a bank denom", () => {
  const parsed = parseChargedAsset(`${TESTNET}:umec`);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.value, { chainId: TESTNET, denom: "umec" });
  assert.equal(formatChargedAsset(parsed.value), `${TESTNET}:umec`);
  assert.equal(chargedAssetKey(parsed.value), `${TESTNET}:umec`);
  assert.equal(sameChargedAsset(parsed.value, { chainId: TESTNET, denom: "umec" }), true);
  assert.equal(sameChargedAsset(parsed.value, { chainId: "me-chain", denom: "umec" }), false);

  // An IBC denom carries a slash and is still one denom.
  const ibc = parseChargedAsset("me-chain:ibc/E811D85E75364BB0687338DBACEB3EF5B3FE7C967BB5F165822AFB21A55E0380");
  assert.equal(ibc.ok, true);

  for (const bad of ["umec", `${TESTNET}:`, `:umec`, `${TESTNET}:1mec`, "chain id:umec", `${"a".repeat(49)}:umec`]) {
    const rejected = parseChargedAsset(bad);
    assert.equal(rejected.ok, false, `\`${bad}\` was accepted as an asset`);
    assert.equal(rejected.error.code, "CHARGE_ASSET_INVALID");
  }
});

test("the service id and the tool must follow the registry grammar", () => {
  const badService = parseChargeHeaders(new Headers(wire({ [TAB_HEADER.chargeService]: "Tab Demo" })));
  assert.equal(badService.ok, false);
  assert.equal(badService.error.code, "CHARGE_SERVICE_INVALID");

  const badTool = parseChargeHeaders(new Headers(wire({ [TAB_HEADER.chargeTool]: "Quote Tool" })));
  assert.equal(badTool.ok, false);
  assert.equal(badTool.error.code, "CHARGE_TOOL_INVALID");
});

test("a repeated header fails loudly rather than resolving to one of its values", () => {
  const reader = headerReaderOf({ ...wire(), [TAB_HEADER.chargeAmount]: ["10000", "99999"] });
  const parsed = parseChargeHeaders(reader);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.code, "CHARGE_AMOUNT_INVALID");
  assert.match(parsed.error.details.value, /10000, 99999/);
});

test("a plain header object is read case-insensitively", () => {
  const lowered = Object.fromEntries(Object.entries(wire()).map(([k, v]) => [k.toLowerCase(), v]));
  const parsed = parseChargeHeaders(lowered);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.value, block());
});

test("the formatter refuses a block it could not have produced", () => {
  for (const [overrides, code] of [
    [{ amount: -1n }, "CHARGE_AMOUNT_INVALID"],
    [{ openAmount: -1n }, "OPEN_AMOUNT_INVALID"],
    [{ headroom: -1n }, "HEADROOM_INVALID"],
    [{ amount: 10_000 }, "CHARGE_AMOUNT_INVALID"],
    [{ asset: { chainId: TESTNET, denom: "1x" } }, "CHARGE_ASSET_INVALID"],
    [{ asset: { chainId: "", denom: "umec" } }, "CHARGE_ASSET_INVALID"],
    [{ serviceId: "x" }, "CHARGE_SERVICE_INVALID"],
    [{ tool: "" }, "CHARGE_TOOL_INVALID"],
  ]) {
    const formatted = formatChargeHeaders(block(overrides));
    assert.equal(formatted.ok, false, `${JSON.stringify(code)} was formatted anyway`);
    assert.equal(formatted.error.code, code);
  }
});

test("the request header carries the Agent's me1 address and nothing else", () => {
  const headers = agentRequestHeaders(AGENT);
  assert.equal(headers.ok, true);
  assert.deepEqual(headers.value, { [TAB_HEADER.agent]: AGENT });

  for (const bad of ["me1notanaddress", meAddress(1).toUpperCase(), "other1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq"]) {
    const refused = agentRequestHeaders(bad);
    assert.equal(refused.ok, false, bad);
    assert.equal(refused.error.code, "AGENT_INVALID");
  }
});
