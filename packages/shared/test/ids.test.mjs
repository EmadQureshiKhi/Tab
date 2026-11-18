import assert from "node:assert/strict";
import test from "node:test";

import {
  fromBech32,
  isDenom,
  isMeAddress,
  isServiceId,
  isToolName,
  toBech32,
} from "../dist/index.js";

const twenty = Uint8Array.from({ length: 20 }, (_, i) => i + 1);

test("bech32 round-trips account bytes under the me prefix", () => {
  const address = toBech32("me", twenty);
  assert.match(address, /^me1[02-9ac-hj-np-z]{38}$/);
  const parts = fromBech32(address);
  assert.equal(parts?.prefix, "me");
  assert.deepEqual([...(parts?.bytes ?? [])], [...twenty]);
  assert.equal(isMeAddress(address), true);
});

test("a published ME account address validates", () => {
  assert.equal(isMeAddress("me1zul6md8facf85ajr6ggnnz5kcuzpn8ex53lk96"), true);
});

test("a changed character, another prefix, mixed case or a short payload is refused", () => {
  const address = toBech32("me", twenty);
  const flipped = `${address.slice(0, -1)}${address.endsWith("q") ? "p" : "q"}`;
  assert.equal(isMeAddress(flipped), false, "checksum");
  assert.equal(isMeAddress(toBech32("cosmos", twenty)), false, "prefix");
  assert.equal(isMeAddress(toBech32("cosmos", twenty), "cosmos"), true, "prefix is a parameter");
  assert.equal(isMeAddress(address.toUpperCase()), false, "upper case is not an account address here");
  assert.equal(isMeAddress(`${address.slice(0, 6)}${address.slice(6).toUpperCase()}`), false, "mixed case");
  assert.equal(isMeAddress(toBech32("me", Uint8Array.from([1, 2, 3]))), false, "payload length");
  assert.equal(isMeAddress(42), false);
  assert.equal(fromBech32("me1"), undefined);
});

test("service ids, tool names and denoms follow their grammars", () => {
  assert.equal(isServiceId("tab.demo.a"), true);
  assert.equal(isServiceId("ab"), false, "too short");
  assert.equal(isServiceId("Tab.Demo"), false, "upper case");
  assert.equal(isServiceId("a".repeat(65)), false, "too long");
  assert.equal(isToolName("verify"), true);
  assert.equal(isToolName(""), false);
  assert.equal(isDenom("umec"), true);
  assert.equal(isDenom("uusdt"), true);
  assert.equal(isDenom("ibc/E811D85E75364BB0687338DBACEB3EF5B3FE7C967BB5F165822AFB21A55E0380"), true);
  assert.equal(isDenom("1mec"), false);
});
