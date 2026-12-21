#!/usr/bin/env node
// Source verification for Tab's contracts: every wasm code id that
// deploy/records names is read back from its chain, and its on-chain SHA-256
// (`code_info.data_hash`) must equal the hash this repository says it is.
//
// Each stored code records `built_from`: the earliest commit whose
// deploy/checksums.txt lists that hash for that artifact. A later change to a
// shared crate changes the bytes of every contract built with it, so an older
// code matches the checksums listed at its own commit and not today's. Its
// source is under the git tag `contract-sources`, and
// contracts/scripts/rebuild-code.sh rebuilds it from there. The checks, per code:
//   1. `git show <built_from>:deploy/checksums.txt` lists the recorded hash
//      for the artifact (and the commit is in this clone and an ancestor of
//      HEAD);
//   2. a live code of <network>-contracts.json (`codes`: the code each Tab
//      contract and curation runs now) also equals today's
//      deploy/checksums.txt, so the deployment runs the code of this commit,
//      or curation has queued the migration to today's code
//      (`queued_upgrades`, written by the upgrade tooling while the migrate
//      delay runs: 35 days on mainnet); probe codes, superseded codes and
//      queued codes are checked against their own commit only;
//   3. the on-chain hash equals the recorded one.
// Probe code 134 on testnet was stored before the reproducible build and never
// listed in deploy/checksums.txt; its record says so (`reproducible: false`)
// and it is compared with the hash its record kept only.
//
//   1. contracts/scripts/build-in-docker.sh --check   rebuild from source; the
//      artifacts must equal deploy/checksums.txt byte for byte;
//   2. node scripts/verify-onchain-code.mjs           every code on chain as above.
// Optionally, --artifacts <dir> also hashes locally built artifacts against
// deploy/checksums.txt, so one command covers both steps after a build.
//
// Which code ids are ours: the `codes`, `queued_upgrades` and
// `superseded_codes` of <network>-contracts.json, and the `code_id` and `superseded` entries of
// <network>-probe.json. Other records may mention code ids of contracts we did
// not write (testnet-did-check.json reads code 128, an existing contract on the
// testnet, to observe the chain's Did error); those are never compared.
//
//   node scripts/verify-onchain-code.mjs [--network testnet|mainnet] [--artifacts <dir>] [--json]
//   node scripts/verify-onchain-code.mjs --built-from <artifact> <sha256>   print the commit that built it
//
// `pnpm verify:chain` runs the same checks through scripts/verify.mjs.
// Needs the git history (a full clone, not a shallow one); otherwise
// dependency-free: fetch, git and node built-ins only.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const RECORDS = join(REPO, "deploy", "records");
export const CHECKSUMS = join(REPO, "deploy", "checksums.txt");

export const ENDPOINTS = {
  testnet: { chainId: "mechain_400-1", rest: "https://beta-hub-1317.explorer-testnet.me" },
  mainnet: { chainId: "me-chain", rest: "http://118.175.0.247:11317" },
};

/** How many times a REST read is tried before it counts as failed. */
export const REST_ATTEMPTS = 6;

/** The wait before try `attempt + 1`: 2, 4, 8, 16 and 30 s, so a node that drops out for up to a minute does not fail a run. */
export const restBackoffMs = (attempt) => Math.min(30_000, 2_000 * 2 ** (attempt - 1));

/** Networks whose last read used up every attempt: later reads there try once, so a node that is down for good fails a run in minutes, not hours. */
const UNANSWERED = new Set();

/**
 * GET a REST path on a network; reads only, so a server error, a timeout or a
 * connection that does not answer is retried with a growing wait. A "not
 * found" answer is final at once. Once a read on a network has used up every
 * attempt, later reads there try once until one is answered again.
 * `options.fetch`, `options.wait` and `options.unanswered` stand in for the
 * network, the clock and that memory in tests.
 */
export async function rest(network, path, options = {}) {
  const url = `${ENDPOINTS[network].rest}${path}`;
  const get = options.fetch ?? fetch;
  const wait = options.wait ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  const unanswered = options.unanswered ?? UNANSWERED;
  const attempts = unanswered.has(network) ? 1 : REST_ATTEMPTS;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await get(url, { signal: AbortSignal.timeout(30_000) });
      const text = await response.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
      if (response.status >= 500 && attempt < attempts && !/code 111|not found/i.test(text)) throw new Error(`HTTP ${response.status}`);
      unanswered.delete(network);
      return { status: response.status, body };
    } catch (err) {
      if (attempt >= attempts) {
        unanswered.add(network);
        return { status: 0, body: String(err.message) };
      }
      await wait(restBackoffMs(attempt));
    }
  }
}

/** The lines of a deploy/checksums.txt as { artifact: sha256 }. */
export function parseChecksums(text) {
  return Object.fromEntries(
    text
      .split("\n")
      .map((line) => line.match(/^([0-9a-f]{64})\s+\*?(\S+)$/))
      .filter(Boolean)
      .map((m) => [m[2], m[1]]),
  );
}

/** deploy/checksums.txt as { artifact: sha256 }. */
export function loadChecksums(file = CHECKSUMS) {
  return parseChecksums(readFileSync(file, "utf8"));
}

/** The artifact file a Tab contract name is built into. */
export const artifactOf = (contract) => (contract === "curation" ? "cw3_fixed_multisig.wasm" : `${contract.replaceAll("-", "_")}.wasm`);

/** Runs git in `repo`; its output, or `undefined` when it fails. */
function git(repo, args) {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return result.status === 0 ? result.stdout : undefined;
}

const commitChecksums = new Map();

/**
 * deploy/checksums.txt as it was at `commit`, as { checksums } or { error }:
 * the commit must be a full 40-digit id, present in this clone and an
 * ancestor of HEAD (so it is part of the history this checkout was built on).
 */
export function checksumsAt(commit, { repo = REPO } = {}) {
  const key = `${repo}\n${commit}`;
  if (commitChecksums.has(key)) return commitChecksums.get(key);
  let answer;
  if (typeof commit !== "string" || !/^[0-9a-f]{40}$/.test(commit)) {
    answer = { error: `built_from ${JSON.stringify(commit)} is not a full commit id` };
  } else if (git(repo, ["cat-file", "-e", `${commit}^{commit}`]) === undefined) {
    answer = { error: `commit ${commit} is not in this clone (a shallow clone? run git fetch --unshallow)` };
  } else if (spawnSync("git", ["merge-base", "--is-ancestor", commit, "HEAD"], { cwd: repo }).status !== 0) {
    answer = { error: `commit ${commit} is not an ancestor of HEAD` };
  } else {
    const text = git(repo, ["show", `${commit}:deploy/checksums.txt`]);
    answer = text === undefined ? { error: `commit ${commit} has no deploy/checksums.txt` } : { checksums: parseChecksums(text) };
  }
  commitChecksums.set(key, answer);
  return answer;
}

/**
 * The commit a stored code was built from: the earliest commit, parents before
 * children, whose deploy/checksums.txt lists `sha256` for `artifact`, or
 * `undefined` when no commit in HEAD's history does. Merges are searched too,
 * since a merge can settle a checksum line itself.
 */
export function findBuiltFrom(artifact, sha256, { repo = REPO } = {}) {
  const list = git(repo, ["log", "--format=%H", "--full-history", "--topo-order", "--reverse", "HEAD", "--", "deploy/checksums.txt"]);
  if (list === undefined) throw new Error("git log failed: findBuiltFrom needs this checkout's git history");
  for (const commit of list.split("\n").filter(Boolean)) {
    const { checksums } = checksumsAt(commit, { repo });
    if (checksums?.[artifact] === sha256) return commit;
  }
  return undefined;
}

const readRecord = (dir, file) => JSON.parse(readFileSync(join(dir, file), "utf8"));

/**
 * Every code id of ours that the records name on `network`, with the hash the
 * record keeps, the commit it was built from and whether it is a live code
 * (which must also equal today's deploy/checksums.txt).
 */
export function collectCodes(network, { recordsDir = RECORDS, checksums = loadChecksums() } = {}) {
  const codes = [];
  const contractsFile = `${network}-contracts.json`;
  if (existsSync(join(recordsDir, contractsFile))) {
    const record = readRecord(recordsDir, contractsFile);
    for (const [name, code] of Object.entries(record.codes ?? {})) {
      codes.push({
        network,
        label: name,
        codeId: Number(code.code_id),
        artifact: code.artifact,
        recorded: code.sha256,
        builtFrom: code.built_from,
        live: true,
        today: checksums[code.artifact],
        queued: record.queued_upgrades?.[name]?.sha256,
        file: contractsFile,
      });
    }
    for (const [name, queued] of Object.entries(record.queued_upgrades ?? {})) {
      codes.push({
        network,
        label: `${name} (queued)`,
        codeId: Number(queued.code_id),
        artifact: queued.artifact ?? artifactOf(name),
        recorded: queued.sha256,
        builtFrom: queued.built_from,
        live: false,
        file: contractsFile,
      });
    }
    for (const old of record.superseded_codes ?? []) {
      codes.push({
        network,
        label: `${old.contract} (superseded)`,
        codeId: Number(old.code_id),
        artifact: old.artifact ?? artifactOf(old.contract),
        recorded: old.sha256,
        builtFrom: old.built_from,
        live: false,
        file: contractsFile,
      });
    }
  }
  const probeFile = `${network}-probe.json`;
  if (existsSync(join(recordsDir, probeFile))) {
    const probe = readRecord(recordsDir, probeFile);
    codes.push({
      network,
      label: "tab-probe",
      codeId: Number(probe.code_id),
      artifact: "tab_probe.wasm",
      recorded: probe.artifact_stored ?? probe.artifact?.sha256,
      builtFrom: probe.built_from,
      live: false,
      file: probeFile,
    });
    for (const old of probe.superseded ?? []) {
      codes.push({
        network,
        label: "tab-probe (superseded)",
        codeId: Number(old.code_id),
        artifact: "tab_probe.wasm",
        recorded: old.artifact_sha256,
        builtFrom: old.built_from,
        unreproducible: old.reproducible === false ? (old.reproducible_note ?? "its record says it is not reproducible") : undefined,
        live: false,
        file: probeFile,
      });
    }
  }
  return codes;
}

/** The on-chain SHA-256 of a stored code, lower-case hex, or an error string. */
export async function onChainHash(network, codeId) {
  const { status, body } = await rest(network, `/cosmwasm/wasm/v1/code/${codeId}`);
  if (status !== 200) return { error: `code ${codeId} not readable (HTTP ${status})` };
  const hash = String(body?.code_info?.data_hash ?? "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash)) return { error: `code ${codeId} has no data_hash` };
  return { hash };
}

/**
 * The hash a code must have on chain, from its build commit (and, for a live
 * code, today's checksums too): `{ expected, source }` or `{ error }`.
 */
export function expectedHash(code, { repo = REPO } = {}) {
  if (!/^[0-9a-f]{64}$/.test(String(code.recorded ?? ""))) return { error: `${code.file} keeps no sha256 for it` };
  if (code.builtFrom === null && code.unreproducible && !code.live) {
    return { expected: code.recorded, source: `the hash ${code.file} kept (no build commit: ${code.unreproducible})` };
  }
  if (code.builtFrom === undefined || code.builtFrom === null) return { error: `${code.file} names no built_from commit for it` };
  const { checksums, error } = checksumsAt(code.builtFrom, { repo });
  if (error) return { error };
  const listed = checksums[code.artifact];
  const short = code.builtFrom.slice(0, 12);
  if (listed !== code.recorded) {
    return { error: `${code.file} records ${code.recorded}; deploy/checksums.txt at ${short} lists ${listed ?? "nothing"} for ${code.artifact}` };
  }
  // While its migration waits the migrate delay, a live code is the one before today's.
  const replacing = code.live && code.today !== code.recorded && code.queued !== undefined && code.queued === code.today;
  if (code.live && code.today !== code.recorded && !replacing) {
    return { error: `live code ${code.recorded} differs from today's deploy/checksums.txt ${code.today ?? "(no line)"} for ${code.artifact}; upgrade it` };
  }
  const note = code.unreproducible ? ` (listed there, but ${code.unreproducible})` : "";
  const today = replacing ? "; today's code is queued to replace it" : code.live ? " and today" : "";
  return { expected: code.recorded, source: `${code.artifact} at ${short}${today}${note}` };
}

/**
 * Compares every code in `codes` with its chain. Calls `ok(line)` or
 * `fail(line)` per code and returns the rows.
 */
export async function checkCodes(codes, { ok = () => {}, fail = () => {}, repo = REPO } = {}) {
  const rows = [];
  for (const code of codes) {
    const what = `${code.network} ${code.label}: code ${code.codeId}`;
    const row = { ...code, expected: null, source: null, onChain: null, match: false };
    rows.push(row);
    const { expected, source, error: recordError } = expectedHash(code, { repo });
    if (recordError) {
      fail(`${what}: ${recordError}`);
      continue;
    }
    Object.assign(row, { expected, source });
    const { hash, error } = await onChainHash(code.network, code.codeId);
    if (error) {
      fail(`${what}: ${error}`);
      continue;
    }
    row.onChain = hash;
    if (hash !== expected) {
      fail(`${what}: on-chain hash ${hash} differs from ${source} ${expected}`);
      continue;
    }
    row.match = true;
    ok(`${what} on-chain sha256 ${hash.slice(0, 16)}... = ${source}`);
  }
  return rows;
}

/** Hashes each artifact named in deploy/checksums.txt inside `dir`. */
export function checkArtifacts(dir, { checksums = loadChecksums(), ok = () => {}, fail = () => {} } = {}) {
  for (const [artifact, expected] of Object.entries(checksums)) {
    const path = join(dir, artifact);
    if (!existsSync(path)) {
      fail(`artifact ${artifact}: not found in ${dir}`);
      continue;
    }
    const got = createHash("sha256").update(readFileSync(path)).digest("hex");
    if (got !== expected) fail(`artifact ${artifact}: sha256 ${got} differs from deploy/checksums.txt ${expected}`);
    else ok(`artifact ${artifact}: sha256 ${got.slice(0, 16)}... = deploy/checksums.txt`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const value = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  if (args.includes("--built-from")) {
    const i = args.indexOf("--built-from");
    const [artifact, sha256] = [args[i + 1], args[i + 2]];
    const commit = artifact && sha256 ? findBuiltFrom(artifact, sha256) : undefined;
    if (commit === undefined) {
      console.error(`no commit in HEAD's history lists ${sha256 ?? "<sha256>"} for ${artifact ?? "<artifact>"} in deploy/checksums.txt`);
      process.exit(1);
    }
    console.log(commit);
    process.exit(0);
  }
  const networks = value("--network") ? [value("--network")] : Object.keys(ENDPOINTS);
  for (const network of networks) {
    if (!ENDPOINTS[network]) throw new Error(`unknown network ${network}`);
  }
  const json = args.includes("--json");
  let failures = 0;
  const ok = (line) => json || console.log(`  ok   ${line}`);
  const fail = (line) => {
    failures += 1;
    if (!json) console.error(`  FAIL ${line}`);
  };

  const artifacts = value("--artifacts");
  if (artifacts) {
    if (!json) console.log(`== local artifacts in ${artifacts}`);
    checkArtifacts(resolve(artifacts), { ok, fail });
  }
  const rows = [];
  for (const network of networks) {
    const codes = collectCodes(network);
    if (!json) console.log(`== ${network} (${ENDPOINTS[network].chainId}): ${codes.length} code id(s) in deploy/records`);
    rows.push(...(await checkCodes(codes, { ok, fail })));
  }
  if (json) {
    console.log(JSON.stringify({ checked_at: new Date().toISOString(), failures, codes: rows }, null, 2));
  } else {
    const matched = rows.filter((r) => r.match).length;
    console.log(failures === 0 ? `\nverify-onchain-code: ${matched} of ${rows.length} code(s) match` : `\nverify-onchain-code: ${failures} check(s) failed`);
  }
  process.exit(failures === 0 ? 0 : 1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
