#!/usr/bin/env node
/**
 * Generates `src/generated/` from the contracts' published interface:
 *
 * - one `<Contract>.types.ts` and `<Contract>.client.ts` per directory in
 *   `contracts/schema/`, written by `@cosmwasm/ts-codegen` (types and the query
 *   and execute clients; nothing else);
 * - `events.ts`, the `tab_*` event table, from `contracts/EVENTS.md` (itself
 *   generated from `tab_types::events::SPEC`);
 * - `reject-codes.ts`, the `record_deliveries` reject codes, from the table in
 *   `contracts/INTERFACES.md`, cross-checked against
 *   `contracts/packages/tab-types/src/codes.rs` so the two cannot disagree.
 *
 * The generator's output is adjusted by fixed rules only, never by hand:
 * its helper module `baseClient.ts` (written for another client library) is
 * dropped, every import is made type-only, relative specifiers get the `.js`
 * suffix Node's ESM resolution needs, and the two helper imports point at
 * `src/contract-client.ts`. Any import this script does not know fails the run,
 * so a generator upgrade that changes its output is noticed rather than
 * shipped.
 *
 * Usage:
 *   node scripts/codegen.mjs           regenerate src/generated/
 *   node scripts/codegen.mjs --check   fail if src/generated/ is out of date (CI)
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_DIR = resolve(PACKAGE_DIR, "..", "..");
const SCHEMA_DIR = join(REPO_DIR, "contracts", "schema");
const EVENTS_MD = join(REPO_DIR, "contracts", "EVENTS.md");
const INTERFACES_MD = join(REPO_DIR, "contracts", "INTERFACES.md");
const CODES_RS = join(REPO_DIR, "contracts", "packages", "tab-types", "src", "codes.rs");
const TARGET = join(PACKAGE_DIR, "src", "generated");

const require = createRequire(import.meta.url);

function fail(message) {
  console.error(`codegen: ${message}`);
  process.exit(1);
}

/** `tab-book` -> `TabBookContract`; the suffix keeps the generated names apart from the SDK's seams. */
function contractName(directory) {
  const pascal = directory
    .split(/[-_]/)
    .filter((part) => part.length > 0)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join("");
  return `${pascal}Contract`;
}

/**
 * Each schema directory, with the folder ts-codegen should read: the combined
 * IDL file when there is one, else a copy of `raw/` (an interface such as the
 * vault hooks has no combined file, and ts-codegen skips any path containing
 * `/raw/`, so the raw files are copied into `staging` under the interface's name).
 */
function schemaDirectories(staging) {
  const found = [];
  for (const entry of readdirSync(SCHEMA_DIR).sort()) {
    const directory = join(SCHEMA_DIR, entry);
    if (!statSync(directory).isDirectory()) continue;
    const combined = join(directory, `${entry}.json`);
    const raw = join(directory, "raw");
    if (existsSync(combined)) {
      found.push({ name: contractName(entry), dir: directory });
    } else if (existsSync(raw)) {
      const copy = join(staging, entry);
      mkdirSync(copy, { recursive: true });
      for (const file of readdirSync(raw).sort()) {
        if (file.endsWith(".json")) writeFileSync(join(copy, file), readFileSync(join(raw, file)));
      }
      found.push({ name: contractName(entry), dir: copy });
    } else {
      fail(`contracts/schema/${entry} has neither ${entry}.json nor raw/`);
    }
  }
  if (found.length === 0) fail("contracts/schema holds no contract schemas");
  return found;
}

// ---------------------------------------------------------------- ts-codegen output rules

/** Where each import the generator writes must point instead. */
const SPECIFIER_MAP = new Map([
  ["./baseClient", "../contract-client.js"],
  ["@interchainjs/types", "../contract-client.js"],
]);

const IMPORT_LINE = /^import \{([^}]*)\} from "([^"]+)";$/;

function adjustGenerated(path) {
  const lines = readFileSync(path, "utf8").split("\n");
  const out = [];
  for (const line of lines) {
    if (!line.startsWith("import ")) {
      out.push(line);
      continue;
    }
    const match = IMPORT_LINE.exec(line);
    if (match === null) fail(`${basename(path)}: an import this script does not know: ${line}`);
    const [, names, specifier] = match;
    let target = SPECIFIER_MAP.get(specifier);
    if (target === undefined && /^\.\/[A-Za-z]+\.types$/.test(specifier)) target = `${specifier}.js`;
    if (target === undefined) fail(`${basename(path)}: an import from ${specifier}, which this script does not map`);
    out.push(`import type {${names}} from "${target}";`);
  }
  writeFileSync(path, out.join("\n"));
}

async function runTsCodegen(outPath, contracts) {
  const codegen = require("@cosmwasm/ts-codegen").default;
  await codegen({
    contracts,
    outPath,
    options: {
      bundle: { enabled: false },
      types: { enabled: true, itemsUseTuples: false, aliasExecuteMsg: false },
      client: { enabled: true, execExtendsQuery: true, noImplicitOverride: true, useDeclareKeyword: false },
      messageComposer: { enabled: false },
      messageBuilder: { enabled: false },
      reactQuery: { enabled: false },
      recoil: { enabled: false },
      useContractsHook: { enabled: false },
    },
  });
  const helper = join(outPath, "baseClient.ts");
  if (!existsSync(helper)) fail("ts-codegen no longer writes baseClient.ts; review the output rules in this script");
  rmSync(helper);
  for (const file of readdirSync(outPath).sort()) {
    if (!file.endsWith(".ts")) continue;
    const path = join(outPath, file);
    adjustGenerated(path);
    // An interface whose messages are not named ExecuteMsg and QueryMsg (the
    // vault hooks) gets a client file that declares nothing; keep its types only.
    if (file.endsWith(".client.ts") && !/^export /m.test(readFileSync(path, "utf8"))) rmSync(path);
  }
}

// ---------------------------------------------------------------- tables from the contract docs

const HEADER = (source) =>
  [
    "/**",
    ` * Generated by packages/chain/scripts/codegen.mjs from ${source}.`,
    " * Do not edit by hand: run `pnpm --filter @tabai/chain codegen`.",
    " */",
    "",
  ].join("\n");

/** Parses EVENTS.md: `## \`tab_<name>\``, "Emitted by ...", a description, and an attribute table. */
function eventsTable() {
  const text = readFileSync(EVENTS_MD, "utf8");
  const sections = text.split(/^## /m).slice(1);
  const events = [];
  for (const section of sections) {
    const [heading, ...body] = section.split("\n");
    const name = /^`tab_([a-z_]+)`$/.exec(heading.trim())?.[1];
    if (name === undefined) fail(`EVENTS.md: unexpected heading "## ${heading}"`);
    const emitted = body.find((line) => line.startsWith("Emitted by "));
    if (emitted === undefined) fail(`EVENTS.md: tab_${name} names no emitter`);
    const emitters = emitted
      .replace(/^Emitted by /, "")
      .replace(/\.$/, "")
      .split(",")
      .map((value) => value.trim());
    const description = body[body.indexOf(emitted) + 1]?.trim() ?? "";
    const attributes = [];
    for (const line of body) {
      const row = /^\| `([a-z_]+)` \| (.*) \|$/.exec(line);
      if (row !== null) attributes.push({ key: row[1], meaning: row[2].trim() });
    }
    if (attributes.length === 0) fail(`EVENTS.md: tab_${name} has no attributes`);
    if (events.some((event) => event.name === name)) fail(`EVENTS.md: tab_${name} appears twice`);
    events.push({ name, emitters, description, attributes });
  }
  if (events.length === 0) fail("EVENTS.md lists no events");

  const lines = [HEADER("contracts/EVENTS.md")];
  lines.push("/** Every `tab_*` event: who emits it and its attributes, in emission order. */");
  lines.push("export const TAB_EVENTS = {");
  for (const event of events) {
    lines.push(`  /** ${event.description.replaceAll("*/", "*\\/")} */`);
    lines.push(`  ${event.name}: {`);
    lines.push(`    emittedBy: [${event.emitters.map((value) => JSON.stringify(value)).join(", ")}],`);
    lines.push(`    attributes: [${event.attributes.map((attribute) => JSON.stringify(attribute.key)).join(", ")}],`);
    lines.push("  },");
  }
  lines.push("} as const;");
  lines.push("");
  lines.push("/** The name of a `tab_*` event, without the prefix. */");
  lines.push("export type TabEventName = keyof typeof TAB_EVENTS;");
  lines.push("");
  lines.push("/** The attribute keys of one event. */");
  lines.push('export type TabEventAttribute<N extends TabEventName> = (typeof TAB_EVENTS)[N]["attributes"][number];');
  lines.push("");
  return lines.join("\n");
}

/** Reads the reject table in INTERFACES.md and checks it against codes.rs. */
function rejectCodesTable() {
  const text = readFileSync(INTERFACES_MD, "utf8");
  const start = text.indexOf("## Reject codes");
  if (start === -1) fail("INTERFACES.md has no reject-code section");
  const rows = [];
  for (const line of text.slice(start).split("\n").slice(1)) {
    if (line.startsWith("## ")) break;
    const row = /^\| (\d+) \| `([a-z_]+)` \| (.*) \|$/.exec(line);
    if (row !== null) rows.push({ code: Number(row[1]), reason: row[2], meaning: row[3].trim() });
  }
  if (rows.length === 0) fail("INTERFACES.md lists no reject codes");
  rows.forEach((row, index) => {
    if (row.code !== index + 1) fail(`INTERFACES.md: reject code ${row.code} is out of order`);
  });

  const rust = readFileSync(CODES_RS, "utf8");
  const numbers = new Map();
  for (const match of rust.matchAll(/^\s{4}([A-Z][A-Za-z]+) = (\d+),$/gm)) numbers.set(match[1], Number(match[2]));
  const names = new Map();
  for (const match of rust.matchAll(/RejectCode::([A-Z][A-Za-z]+) => "([a-z_]+)",/g)) names.set(match[1], match[2]);
  if (numbers.size !== rows.length || names.size !== rows.length) {
    fail(`codes.rs has ${numbers.size} numbers and ${names.size} names; INTERFACES.md has ${rows.length} rows`);
  }
  for (const [variant, number] of numbers) {
    const row = rows[number - 1];
    if (row === undefined || row.reason !== names.get(variant)) {
      fail(`codes.rs ${variant} = ${number} is "${names.get(variant)}", INTERFACES.md row ${number} says "${row?.reason}"`);
    }
  }

  const lines = [HEADER("the reject-code table in contracts/INTERFACES.md, checked against tab-types codes.rs")];
  lines.push("/** Why `record_deliveries` skipped an item, in check order. Numbers never change. */");
  lines.push("export const REJECT_CODES = [");
  for (const row of rows) {
    lines.push(`  { code: ${row.code}, reason: ${JSON.stringify(row.reason)}, meaning: ${JSON.stringify(row.meaning.replace(/`/g, ""))} },`);
  }
  lines.push("] as const;");
  lines.push("");
  lines.push("/** The snake_case name of a reject code, as `tab_delivery_rejected` reports it in `reason`. */");
  lines.push('export type RejectReason = (typeof REJECT_CODES)[number]["reason"];');
  lines.push("");
  return lines.join("\n");
}

function writeIndex(outPath, names) {
  const lines = [HEADER("contracts/schema")];
  for (const name of names) {
    lines.push(`export * as ${name}Types from "./${name}.types.js";`);
    if (existsSync(join(outPath, `${name}.client.ts`))) lines.push(`export * from "./${name}.client.js";`);
  }
  lines.push('export * from "./events.js";');
  lines.push('export * from "./reject-codes.js";');
  lines.push("");
  writeFileSync(join(outPath, "index.ts"), lines.join("\n"));
}

async function generate(outPath, staging) {
  mkdirSync(outPath, { recursive: true });
  const contracts = schemaDirectories(staging);
  await runTsCodegen(outPath, contracts);
  writeFileSync(join(outPath, "events.ts"), eventsTable());
  writeFileSync(join(outPath, "reject-codes.ts"), rejectCodesTable());
  writeIndex(
    outPath,
    contracts.map((contract) => contract.name),
  );
}

// ---------------------------------------------------------------- check and gate

function sameTree(a, b) {
  const left = readdirSync(a).sort();
  const right = readdirSync(b).sort();
  const differences = [];
  for (const file of new Set([...left, ...right])) {
    if (!left.includes(file)) differences.push(`missing from src/generated: ${file}`);
    else if (!right.includes(file)) differences.push(`stale in src/generated: ${file}`);
    else if (readFileSync(join(a, file), "utf8") !== readFileSync(join(b, file), "utf8")) differences.push(`differs: ${file}`);
  }
  return differences;
}

const check = process.argv.includes("--check");
const scratch = mkdtempSync(join(tmpdir(), "tab-chain-codegen-"));
const staging = mkdtempSync(join(tmpdir(), "tab-chain-schema-"));
try {
  await generate(scratch, staging);
  if (check) {
    const differences = existsSync(TARGET) ? sameTree(scratch, TARGET) : ["src/generated does not exist"];
    if (differences.length > 0) {
      for (const line of differences) console.error(`  ${line}`);
      fail("src/generated is out of date; run `pnpm --filter @tabai/chain codegen`");
    }
    console.log("codegen: src/generated is up to date");
  } else {
    rmSync(TARGET, { recursive: true, force: true });
    mkdirSync(TARGET, { recursive: true });
    for (const file of readdirSync(scratch).sort()) {
      writeFileSync(join(TARGET, file), readFileSync(join(scratch, file)));
    }
    console.log(`codegen: wrote ${readdirSync(TARGET).length} files to src/generated`);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
  rmSync(staging, { recursive: true, force: true });
}
