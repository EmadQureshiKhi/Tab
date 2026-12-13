/**
 * An input's placeholder is grey text in an empty box, and on a phone a grey
 * "0.25" reads as a value already filled in: a person then signs without the
 * amount they meant, or finds the button refusing an empty box. Placeholders
 * in the app's screens are words, never numbers and never computed values.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROOTS = ["components", "app"];

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sources(path));
    else if (path.endsWith(".tsx")) out.push(path);
  }
  return out;
}

test("no placeholder in the app reads as a number or is computed", () => {
  const found: string[] = [];
  for (const file of ROOTS.flatMap((root) => sources(root))) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/placeholder=(\{[^}]*\}|"[^"]*")/g)) {
      const value = match[1] ?? "";
      const literal = value.startsWith('"') ? value.slice(1, -1) : /^\{\s*"([^"]*)"\s*\}$/.exec(value)?.[1];
      // A string literal inside braces is a fixed text, like a quoted one.
      if (literal === undefined) {
        found.push(`${file}: computed placeholder ${value}`);
        continue;
      }
      if (/^\s*[\d.,]+\s*$/.test(literal)) found.push(`${file}: numeric placeholder "${literal}"`);
    }
  }
  assert.deepEqual(found, []);
});
