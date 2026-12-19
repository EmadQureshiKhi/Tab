#!/usr/bin/env node
/**
 * Tracked-versus-ignored assertion for the `secret-scan` job.
 *
 * The ignore rules keep local working directories, private notes and secrets
 * out of version control. A secret scanner will not catch a breach of that rule:
 * a scratch directory or a populated `.env` can enter history carrying nothing a
 * detector recognises and still be exactly what the rule exists to prevent. So
 * the rule is asserted directly.
 *
 * The assertion is `git ls-files --cached --ignored --exclude-standard`: every
 * path git tracks that git also ignores. That set must be empty.
 *
 * Usage: node .github/scripts/tracked-ignore-check.mjs [repository root]
 * Exit codes: 0 the tracked and ignored sets are disjoint, 1 they overlap,
 * 2 the check could not run.
 */

import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const root = resolve(process.argv[2] ?? ".");

let overlap;
try {
  overlap = execFileSync("git", ["ls-files", "-z", "--cached", "--ignored", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter((entry) => entry.length > 0);
} catch (error) {
  console.error(`tracked-ignore: git refused to list paths: ${String(error.message).trim()}`);
  process.exit(2);
}

if (overlap.length > 0) {
  console.error(`tracked-ignore: ${overlap.length} tracked path(s) match the ignore rules:`);
  for (const path of overlap) console.error(`  ${path}`);
  process.exit(1);
}
console.log("tracked-ignore: no tracked path matches the ignore rules.");
