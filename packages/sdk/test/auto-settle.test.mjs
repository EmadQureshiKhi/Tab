/**
 * Auto-settle: the policy on its own, and `tab_call` with it on.
 *
 * The policy is pure, so it is checked case by case. `tab_call` is driven with
 * the same Service and strategy doubles the tool tests use: a call that leaves
 * the tab at the Agent's amount is followed by a Settlement of the whole tab, a
 * call the limit refused is settled for and made once more, and with no policy
 * nothing about `tab_call` changes.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { decideAutoSettle, parseAutoSettleAt } from "../dist/payments/auto-settle.js";
import { createTabToolset } from "../dist/mcp/toolset.js";
import { resolveTabMcpSettings } from "../dist/mcp/settings.js";
import { ME_TESTNET } from "@tabai/shared";
import { TESTNET, meAddress, txHash } from "./helpers.mjs";

const AGENT = meAddress(1);
const SERVICE_ID = "tab.demo.a";
const TOOL = "quote";
const silent = { debug() {}, info() {}, warn() {}, error() {} };

/* ----------------------------------------------------------- the policy */

test("the policy settles the whole tab, for the most urgent reason, and never an empty one", () => {
  const policy = { atBaseUnits: 50_000n, windowShare: 0.5 };
  assert.deepEqual(decideAutoSettle(policy, { openAmount: 0n, delinquent: true, declined: true }), { settle: false }, "nothing open is nothing to settle");
  assert.deepEqual(decideAutoSettle(policy, { openAmount: 10_000n }), { settle: false });
  assert.deepEqual(decideAutoSettle(policy, { openAmount: 50_000n }), { settle: true, amount: 50_000n, reason: "threshold" });
  assert.deepEqual(decideAutoSettle(policy, { openAmount: 10_000n, declined: true }), { settle: true, amount: 10_000n, reason: "limit" });
  assert.deepEqual(decideAutoSettle(policy, { openAmount: 10_000n, delinquent: true, declined: true }), { settle: true, amount: 10_000n, reason: "delinquent" });
  // Half of a six-hour window: three hours after the oldest charge, and not a second before.
  const aged = { openAmount: 10_000n, oldestUnsettledAt: 1_000n, windowSeconds: 21_600n };
  assert.deepEqual(decideAutoSettle(policy, { ...aged, now: 1_000n + 10_799n }), { settle: false });
  assert.deepEqual(decideAutoSettle(policy, { ...aged, now: 1_000n + 10_800n }), { settle: true, amount: 10_000n, reason: "window" });
  assert.deepEqual(decideAutoSettle({ atBaseUnits: 50_000n }, { ...aged, now: 99_999n }), { settle: false }, "without a window share, age alone settles nothing");
});

test("the amount is a whole number of base units, and anything else is refused by name", () => {
  assert.deepEqual(parseAutoSettleAt("500000"), { ok: true, value: { atBaseUnits: 500_000n } });
  assert.deepEqual(parseAutoSettleAt(500000), { ok: true, value: { atBaseUnits: 500_000n } });
  assert.deepEqual(parseAutoSettleAt(undefined), { ok: true, value: undefined });
  assert.deepEqual(parseAutoSettleAt(" "), { ok: true, value: undefined });
  for (const bad of ["0", "1.5", "-3", "half", "1e6"]) {
    const parsed = parseAutoSettleAt(bad);
    assert.equal(parsed.ok, false, bad);
    assert.equal(parsed.error.code, "AUTO_SETTLE_INVALID");
  }
});

test("settings take auto-settle from options, then tab.config, then TAB_AUTO_SETTLE_AT, and an invalid one leaves it off", async () => {
  const base = { agent: AGENT, logger: silent };
  assert.equal((await resolveTabMcpSettings({ ...base, config: false, env: {} })).autoSettle, undefined, "off unless asked for");
  const fromEnv = await resolveTabMcpSettings({ ...base, config: false, env: { TAB_AUTO_SETTLE_AT: "250000" } });
  assert.deepEqual(fromEnv.autoSettle, { atBaseUnits: 250_000n });
  assert.equal(fromEnv.sources.autoSettle, "env TAB_AUTO_SETTLE_AT");
  const fromConfig = await resolveTabMcpSettings({ ...base, config: { autoSettle: { atBaseUnits: "100000" } }, env: { TAB_AUTO_SETTLE_AT: "250000" } });
  assert.deepEqual(fromConfig.autoSettle, { atBaseUnits: 100_000n }, "tab.config beats the environment");
  const fromOptions = await resolveTabMcpSettings({ ...base, autoSettleAt: 7n, config: { autoSettle: { atBaseUnits: "100000" } }, env: {} });
  assert.deepEqual(fromOptions.autoSettle, { atBaseUnits: 7n });
  const invalid = await resolveTabMcpSettings({ ...base, config: false, env: { TAB_AUTO_SETTLE_AT: "lots" } });
  assert.equal(invalid.autoSettle, undefined);
});

/* ------------------------------------------------------ tab_call with it on */

const settings = (overrides = {}) => ({
  agent: AGENT,
  ownerDid: undefined,
  indexerUrl: "http://indexer.test",
  network: ME_TESTNET,
  restUrl: ME_TESTNET.restUrl,
  services: [{ serviceId: SERVICE_ID, endpoint: "http://service.test" }],
  strategyId: undefined,
  claimSigner: undefined,
  prepay: undefined,
  autoSettle: undefined,
  sources: {},
  ...overrides,
});

/** A Service whose answers come from a script, one per call, recording each. */
function service(script) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    const step = script.shift() ?? { status: 200, openAmount: "0" };
    return {
      status: step.status,
      headers: {
        "tab-charge-amount": step.amount ?? "10000",
        "tab-charge-asset": `${TESTNET}:umec`,
        "tab-charge-service": SERVICE_ID,
        "tab-charge-tool": TOOL,
        "tab-open-tab": step.openAmount,
        "tab-headroom": step.headroom ?? "4000000",
      },
      json: async () => ({ quote: "a quote" }),
    };
  };
  return { calls, fetchImpl };
}

/** A strategy registry that would record anything settled. */
function strategies() {
  const settled = [];
  const strategy = {
    id: "stub",
    chainIds: [TESTNET],
    supports: (asset) => asset.chainId === TESTNET,
    quote: async (request) => ({ ok: true, value: { amount: request.amount, asset: request.asset, feeNote: "" } }),
    settle: async (request) => (settled.push(request), { ok: false, error: { category: "INTERNAL", code: "UNREACHABLE", message: "never", retryable: false } }),
  };
  return {
    settled,
    registry: {
      register: () => ({ ok: true, value: { strategy, action: "registered" } }),
      unregister: () => false,
      list: () => [strategy],
      clear: () => {},
      resolve: () => ({ ok: true, value: strategy }),
    },
  };
}

// The threshold and limit paths settle on chain; they are exercised over the
// contracts' stand-in in mcp-chain.test.mjs.

test("with auto-settle off, tab_call never settles", async () => {
  const svc = service([{ status: 200, openAmount: "99000000" }]);
  const s = strategies();
  const toolset = createTabToolset({ settings: settings(), fetchImpl: svc.fetchImpl, strategies: s.registry, logger: silent });
  const output = await toolset.call({ serviceId: SERVICE_ID, tool: TOOL });
  assert.equal(output.ok, true);
  assert.equal(output.autoSettle, undefined);
  assert.equal(s.settled.length, 0);
});
