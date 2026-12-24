/**
 * The light entry: a page that signs with a wallet loads no signing library
 * for it, and its own address arithmetic agrees with the library's.
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { keccak256, ripemd160, Secp256k1, sha256 } from "@cosmjs/crypto";
import { toBech32 } from "@cosmjs/encoding";

import { importsOf, isPackageSpecifier, packageOf, reachedFrom } from "../../../scripts/pack/external-imports.mjs";
import { addressOf, rawAddressOf } from "../dist/light.js";

const DIST = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");

test("the light entry reaches no signing library, however far its imports are followed", () => {
  const packages = new Set();
  for (const file of reachedFrom([join(DIST, "light.js")])) {
    for (const specifier of importsOf(readFileSync(file, "utf8"))) if (isPackageSpecifier(specifier)) packages.add(packageOf(specifier));
  }
  assert.deepEqual([...packages].sort(), ["@cosmjs/encoding", "@noble/hashes", "@tabai/shared", "cosmjs-types"]);
});

test("the signing entry reaches none of Tab's contract types", () => {
  const files = [...reachedFrom([join(DIST, "signing.js"), join(DIST, "signing.d.ts"), join(DIST, "light.js"), join(DIST, "light.d.ts")])];
  assert.deepEqual(files.filter((file) => file.includes("generated")), []);
});

test("addresses of both styles agree with cosmjs over random keys", () => {
  let odd = 0;
  for (let i = 0; i < 200; i += 1) {
    const { pubkey } = Secp256k1.makeKeypair(randomBytes(32));
    const compressed = Secp256k1.compressPubkey(pubkey);
    odd += compressed[0] === 3 ? 1 : 0;
    const standard = ripemd160(sha256(compressed));
    const evm = keccak256(pubkey.slice(1)).slice(-20);
    assert.deepEqual(rawAddressOf("secp256k1", compressed), standard);
    assert.deepEqual(rawAddressOf("ethsecp256k1", compressed), evm);
    assert.deepEqual(addressOf("ethsecp256k1", compressed), { ok: true, value: toBech32("me", evm) });
  }
  assert.ok(odd > 0 && odd < 200, "both parities were tried");
});

test("an x with no point on the curve is refused for the EVM style, which needs the whole point", () => {
  // x = 5 and x = p are not coordinates of any point.
  const none = [Uint8Array.from([2, ...new Array(31).fill(0), 5]), Uint8Array.from([2, ...Buffer.from("fffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f", "hex")])];
  for (const key of none) {
    const answer = addressOf("ethsecp256k1", key);
    assert.equal(answer.ok, false);
    assert.match(answer.error.message, /not a point of secp256k1/);
    assert.throws(() => rawAddressOf("ethsecp256k1", key), RangeError);
  }
});
