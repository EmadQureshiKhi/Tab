/** The README's code, by the file name each block carries: the tests run what a reader copies, not a copy of it. */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), "..");

export const readmeText = () => readFileSync(join(PACKAGE, "README.md"), "utf8");

/** Every fenced block as `{ language, file, code }`; `file` is empty for a shell block. */
export function readmeBlocks() {
  return [...readmeText().matchAll(/^```(\S+)(?: ([^\n]+))?\n([\s\S]*?)^```$/gm)].map(([, language, file = "", code]) => ({ language, file, code }));
}

/**
 * Writes the README's files into a new directory under `parent`. By default
 * that is this package's `out`, which git ignores and where they import the
 * package by its own name.
 */
export function writeReadmeFiles(parent = join(PACKAGE, "out")) {
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(parent, "readme-"));
  for (const { file, code } of readmeBlocks()) {
    if (file === "") continue;
    mkdirSync(dirname(join(directory, file)), { recursive: true });
    writeFileSync(join(directory, file), code);
  }
  return directory;
}
