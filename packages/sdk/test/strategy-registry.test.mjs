/**
 * The registration and resolution half of the seam.
 */

import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import {
  clearPaymentStrategies,
  createStrategyRegistry,
  listPaymentStrategies,
  registerPaymentStrategy,
  resolvePaymentStrategy,
  validatePaymentStrategy,
} from "../dist/index.js";

const MEC = { chainId: "mechain_400-1", denom: "umec", decimals: 8, symbol: "MEC" };
const USDT = { chainId: "me-chain", denom: "uusdt", decimals: 6, symbol: "USDT" };

/** A strategy for one chainId, written against no import of the package. */
function stubStrategy(id, chainId, extra = {}) {
  return {
    id,
    chainIds: [chainId],
    supports: (asset) => asset.chainId === chainId,
    quote: async (request) => ({ ok: true, value: { amount: request.amount, asset: request.asset, feeNote: "" } }),
    settle: async () => ({ ok: false, error: { category: "INTERNAL", code: "STUB", message: "stub", retryable: false } }),
    ...extra,
  };
}

function collectingLogger() {
  const lines = [];
  const push = (level) => (message, fields) => lines.push({ level, message, fields });
  return { lines, debug: push("debug"), info: push("info"), warn: push("warn"), error: push("error") };
}

beforeEach(() => clearPaymentStrategies());
after(() => clearPaymentStrategies());

test("a structurally valid strategy passes validation and a malformed one is a VALIDATION result", () => {
  assert.equal(validatePaymentStrategy(stubStrategy("ok", "mechain_400-1")).ok, true);

  const numericChainId = validatePaymentStrategy({ ...stubStrategy("n", "mechain_400-1"), chainIds: [1] });
  assert.equal(numericChainId.ok, false);
  assert.equal(numericChainId.error.category, "VALIDATION");
  assert.match(numericChainId.error.message, /non-empty string/);

  const noSettle = { ...stubStrategy("s", "mechain_400-1") };
  delete noSettle.settle;
  assert.equal(validatePaymentStrategy(noSettle).ok, false);
  assert.equal(validatePaymentStrategy(null).ok, false);
});

test("module-level registration is idempotent by id and replacement keeps the earlier position", () => {
  const logger = collectingLogger();
  const first = stubStrategy("first", "mechain_400-1");
  const second = stubStrategy("second", "me-chain");

  assert.equal(registerPaymentStrategy(first, { logger }).value.action, "registered");
  assert.equal(registerPaymentStrategy(second, { logger }).value.action, "registered");

  // The same object again changes nothing and warns about nothing.
  const again = registerPaymentStrategy(first, { logger });
  assert.equal(again.value.action, "unchanged");
  assert.deepEqual(
    listPaymentStrategies().map((s) => s.id),
    ["first", "second"],
  );
  assert.equal(logger.lines.filter((line) => line.level === "warn").length, 0);

  // A different object under a live id replaces it, in place, with a warning.
  const replacement = stubStrategy("first", "me-chain");
  const replaced = registerPaymentStrategy(replacement, { logger });
  assert.equal(replaced.value.action, "replaced");
  assert.equal(replaced.value.previous, first);
  assert.deepEqual(
    listPaymentStrategies().map((s) => s.id),
    ["first", "second"],
  );
  assert.equal(logger.lines.filter((line) => line.level === "warn").length, 1);
});

test("resolution takes an explicit id first, then registration order", () => {
  const testnet = stubStrategy("testnet", "mechain_400-1");
  const alsoTestnet = stubStrategy("also-testnet", "mechain_400-1");
  registerPaymentStrategy(testnet);
  registerPaymentStrategy(alsoTestnet);

  assert.equal(resolvePaymentStrategy({ asset: MEC }).value.id, "testnet");
  assert.equal(
    resolvePaymentStrategy({ asset: MEC, strategyId: "also-testnet" }).value.id,
    "also-testnet",
  );

  const unknown = resolvePaymentStrategy({ asset: MEC, strategyId: "nope" });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, "STRATEGY_NOT_FOUND");

  const mismatch = resolvePaymentStrategy({ asset: USDT, strategyId: "testnet" });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, "STRATEGY_ASSET_MISMATCH");

  const none = resolvePaymentStrategy({ asset: USDT });
  assert.equal(none.ok, false);
  assert.equal(none.error.code, "NO_STRATEGY_FOR_ASSET");
});

test("injected strategies resolve before module-level ones and an isolated registry ignores them", () => {
  registerPaymentStrategy(stubStrategy("module", "mechain_400-1"));
  const injected = createStrategyRegistry({ strategies: [stubStrategy("injected", "mechain_400-1")] });

  assert.deepEqual(
    injected.list().map((s) => s.id),
    ["injected", "module"],
  );
  assert.equal(injected.resolve({ asset: MEC }).value.id, "injected");
  assert.equal(injected.get("module").id, "module");

  const isolated = createStrategyRegistry({ strategies: [stubStrategy("only", "mechain_400-1")], inherit: false });
  assert.deepEqual(
    isolated.list().map((s) => s.id),
    ["only"],
  );
  assert.equal(isolated.get("module"), undefined);

  // Removing an injected strategy never reaches into the module-level registry.
  injected.unregister("injected");
  assert.equal(injected.resolve({ asset: MEC }).value.id, "module");
  assert.deepEqual(
    listPaymentStrategies().map((s) => s.id),
    ["module"],
  );
});

test("a supports() that throws is read as unsupported rather than taking down the resolution", () => {
  const logger = collectingLogger();
  const hostile = stubStrategy("hostile", "other-chain", {
    supports: () => {
      throw new Error("consumer code");
    },
  });
  const registry = createStrategyRegistry({
    strategies: [hostile, stubStrategy("sound", "mechain_400-1")],
    inherit: false,
    logger,
  });

  assert.equal(registry.resolve({ asset: MEC }).value.id, "sound");
  assert.equal(
    logger.lines.some((line) => line.level === "warn" && line.fields.strategyId === "hostile"),
    true,
  );
});
