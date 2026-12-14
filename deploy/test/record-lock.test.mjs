import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { lockRecord } from "../lib/record-lock.mjs";

function inDir(check) {
  const dir = mkdtempSync(join(tmpdir(), "tab-lock-"));
  try {
    check(join(dir, "mainnet-launch.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a second run on the same record refuses while the first is alive", () => {
  inDir((record) => {
    // The test runner's parent stands in for another live run.
    writeFileSync(`${record}.lock`, `${process.ppid}\n`);
    assert.throws(() => lockRecord(record), /another run \(process \d+\) is writing/);
    assert.equal(readFileSync(`${record}.lock`, "utf8").trim(), String(process.ppid));
  });
});

test("a lock left by a process that has gone is taken over, and released after", () => {
  inDir((record) => {
    writeFileSync(`${record}.lock`, "999999999\n");
    const release = lockRecord(record);
    assert.equal(readFileSync(`${record}.lock`, "utf8").trim(), String(process.pid));
    release();
    assert.equal(existsSync(`${record}.lock`), false);
  });
});

test("a free record is locked for this process", () => {
  inDir((record) => {
    const release = lockRecord(record);
    assert.equal(existsSync(`${record}.lock`), true);
    release();
    assert.equal(existsSync(`${record}.lock`), false);
  });
});
