// Verification by build commit (scripts/verify-onchain-code.mjs): which
// commit built a code, what its deploy/checksums.txt lists, and when a
// recorded code is accepted. Runs against a throwaway git repository, so it
// needs no network and no history of this one.
//
//   cd deploy && pnpm test

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { checksumsAt, collectCodes, expectedHash, findBuiltFrom, parseChecksums } from "../../scripts/verify-onchain-code.mjs";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
let repo;
const commits = {};

function git(...args) {
  const result = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}
function commitChecksums(name, lines) {
  writeFileSync(join(repo, "deploy/checksums.txt"), `${lines.join("\n")}\n`);
  git("add", "deploy/checksums.txt");
  git("commit", "-q", "-m", name);
  commits[name] = git("rev-parse", "HEAD");
}

before(() => {
  repo = mkdtempSync(join(tmpdir(), "tab-built-from-"));
  mkdirSync(join(repo, "deploy"));
  git("init", "-q", "-b", "main");
  commitChecksums("first build", [`${A}  tab_probe.wasm`, `${B}  tab_book.wasm`]);
  commitChecksums("shared crate change", [`${C}  tab_probe.wasm`, `${B}  tab_book.wasm`]);
  // A commit on a side branch, never merged: not an ancestor of HEAD.
  git("checkout", "-q", "-b", "side");
  commitChecksums("side build", [`${"d".repeat(64)}  tab_probe.wasm`]);
  git("checkout", "-q", "main");
});
after(() => rmSync(repo, { recursive: true, force: true }));

test("parseChecksums reads sha256sum lines, with or without the binary marker", () => {
  assert.deepEqual(parseChecksums(`${A}  tab_probe.wasm\n${B} *tab_book.wasm\nnot a line\n`), { "tab_probe.wasm": A, "tab_book.wasm": B });
});

test("findBuiltFrom names the earliest commit that lists the hash", () => {
  assert.equal(findBuiltFrom("tab_probe.wasm", A, { repo }), commits["first build"]);
  assert.equal(findBuiltFrom("tab_probe.wasm", C, { repo }), commits["shared crate change"]);
  // Unchanged across both commits: the first one built it.
  assert.equal(findBuiltFrom("tab_book.wasm", B, { repo }), commits["first build"]);
  assert.equal(findBuiltFrom("tab_book.wasm", A, { repo }), undefined, "listed, but for another artifact");
  assert.equal(findBuiltFrom("tab_probe.wasm", "d".repeat(64), { repo }), undefined, "only on a branch HEAD does not contain");
});

test("checksumsAt refuses short ids, unknown commits and commits outside HEAD's history", () => {
  assert.deepEqual(checksumsAt(commits["first build"], { repo }).checksums, { "tab_probe.wasm": A, "tab_book.wasm": B });
  assert.match(checksumsAt(commits["first build"].slice(0, 12), { repo }).error, /not a full commit id/);
  assert.match(checksumsAt("0".repeat(40), { repo }).error, /not in this clone/);
  assert.match(checksumsAt(commits["side build"], { repo }).error, /not an ancestor of HEAD/);
});

test("an older code matches its own commit, not today's checksums", () => {
  const probe = { file: "testnet-probe.json", artifact: "tab_probe.wasm", recorded: A, builtFrom: commits["first build"], live: false };
  assert.equal(expectedHash(probe, { repo }).expected, A);
  assert.match(expectedHash({ ...probe, builtFrom: commits["shared crate change"] }, { repo }).error, /lists c{64} for tab_probe\.wasm/);
  assert.match(expectedHash({ ...probe, builtFrom: undefined }, { repo }).error, /names no built_from/);
});

test("a live code must also equal today's checksums", () => {
  const book = { file: "testnet-contracts.json", artifact: "tab_book.wasm", recorded: B, builtFrom: commits["first build"], live: true, today: B };
  assert.equal(expectedHash(book, { repo }).expected, B);
  assert.match(expectedHash({ ...book, today: C }, { repo }).error, /differs from today's deploy\/checksums\.txt/);
  const oldProbe = { file: "testnet-contracts.json", artifact: "tab_probe.wasm", recorded: A, builtFrom: commits["first build"], live: true, today: C };
  assert.match(expectedHash(oldProbe, { repo }).error, /upgrade it/);
});

test("a code built before the reproducible build is checked against its recorded hash only, and only when not live", () => {
  const early = { file: "testnet-probe.json", artifact: "tab_probe.wasm", recorded: "e".repeat(64), builtFrom: null, unreproducible: "never listed", live: false };
  const answer = expectedHash(early, { repo });
  assert.equal(answer.expected, "e".repeat(64));
  assert.match(answer.source, /no build commit: never listed/);
  assert.match(expectedHash({ ...early, live: true }, { repo }).error, /names no built_from/);
  assert.match(expectedHash({ ...early, unreproducible: undefined }, { repo }).error, /names no built_from/);
});

test("while its migration to today's code is queued, a live code may differ from today's checksums", () => {
  const book = { file: "mainnet-contracts.json", artifact: "tab_book.wasm", recorded: B, builtFrom: commits["first build"], live: true, today: C };
  const waiting = expectedHash({ ...book, queued: C }, { repo });
  assert.equal(waiting.expected, B);
  assert.match(waiting.source, /today's code is queued to replace it/);
  assert.match(expectedHash({ ...book, queued: A }, { repo }).error, /differs from today's deploy\/checksums\.txt/, "a queued code other than today's is no excuse");
  assert.match(expectedHash(book, { repo }).error, /upgrade it/);
});

test("a queued code is collected and checked against its own build commit", () => {
  const dir = mkdtempSync(join(tmpdir(), "tab-records-"));
  try {
    // The shared crate change moved tab_probe.wasm from A to C: A runs, C waits.
    const record = {
      codes: { "tab-probe": { artifact: "tab_probe.wasm", sha256: A, built_from: commits["first build"], code_id: 13 } },
      queued_upgrades: { "tab-probe": { code_id: 21, artifact: "tab_probe.wasm", sha256: C, built_from: commits["shared crate change"], change_id: 7 } },
    };
    writeFileSync(join(dir, "mainnet-contracts.json"), JSON.stringify(record));
    const codes = collectCodes("mainnet", { recordsDir: dir, checksums: { "tab_probe.wasm": C } });
    assert.deepEqual(codes.map((c) => [c.label, c.codeId, c.live, c.queued]), [["tab-probe", 13, true, C], ["tab-probe (queued)", 21, false, undefined]]);
    for (const code of codes) assert.equal(expectedHash(code, { repo }).error, undefined, code.label);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
