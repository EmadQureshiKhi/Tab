/**
 * The button's QR code, read back by a reader that shares no code with it, and
 * the one file the handler serves.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import jsQR from "jsqr";

import { qrCode } from "../dist/button/qr.js";

/** The code as a picture, black on white with its border, as the button draws it. */
function read(text, { scale = 4 } = {}) {
  const rows = qrCode(text);
  assert.ok(rows, `no code for ${text.length} characters`);
  const size = (rows.length + 8) * scale;
  const pixels = new Uint8ClampedArray(size * size * 4).fill(255);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (rows[Math.floor(y / scale) - 4]?.[Math.floor(x / scale) - 4] === true) pixels.fill(0, (y * size + x) * 4, (y * size + x) * 4 + 3);
    }
  }
  return { version: (rows.length - 17) / 4, data: jsQR(pixels, size, size)?.data };
}

test("every length up to the longest is read back as it was written, in every version from 1 to 10", () => {
  const versions = new Set();
  const letters = "https://tab.example/approve/K7QF2MXP?chain=mechain_400-1&x=";
  for (let length = 1; length <= 213; length += 1) {
    const text = Array.from({ length }, (_, i) => letters[(i * 7 + length) % letters.length]).join("");
    const { version, data } = read(text);
    assert.equal(data, text, `${length} characters`);
    versions.add(version);
  }
  assert.deepEqual([...versions], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test("a link to Tab is a small code, and one that does not fit is no code instead of a wrong one", () => {
  const link = "https://tab-on-me-app.vercel.app/approve/K7QF2MXP?chain=mechain_400-1";
  assert.deepEqual(read(link), { version: 5, data: link });
  assert.equal(read("café ü").data, "café ü");
  assert.equal(qrCode("x".repeat(214)), undefined);
});

test("the button the handler serves is the one in src/button", () => {
  execFileSync(process.execPath, [fileURLToPath(new URL("../scripts/button-source.mjs", import.meta.url)), "--check"]);
});
