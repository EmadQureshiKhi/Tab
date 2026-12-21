/**
 * The service's edges: the CSV reader, configuration from the environment,
 * the chain readers against recorded testnet answers, and payment history
 * from the indexer.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadAiConfig } from "../src/config.js";
import { parseCsv } from "../src/csv.js";
import { chainConfig, contractVersion, restRawReader } from "@tabai/chain";
import { err, ok } from "@tabai/shared";

import { chainMeIdReader, chainReader, indexerPaymentHistory, type Fetch } from "../src/chain.js";

const here = dirname(fileURLToPath(import.meta.url));
const didCheck = JSON.parse(readFileSync(join(here, "..", "..", "..", "deploy", "records", "testnet-did-check.json"), "utf8")) as {
  subjects: Record<string, string>;
  rest: Record<string, { status: number; body: unknown }>;
};

test("CSV: quotes, escaped quotes, CRLF, a byte-order mark and blank lines", () => {
  const parsed = parseCsv('﻿a,b,c\r\n"x, y","say ""hi""",\r\n\r\nlast,"multi\nline",z\n');
  assert.deepEqual(parsed, {
    ok: true,
    value: [
      ["a", "b", "c"],
      ["x, y", 'say "hi"', ""],
      ["last", "multi\nline", "z"],
    ],
  });
  assert.deepEqual(parseCsv("only"), { ok: true, value: [["only"]] });
});

test("CSV: malformed quoting is an error, never a guess", () => {
  for (const [input, why] of [
    ['a,b"c', "quote inside"],
    ['"open,b', "never closed"],
    ['"a"b,c', "text after"],
  ] as const) {
    const parsed = parseCsv(input);
    assert.equal(parsed.ok, false, why);
    if (!parsed.ok) assert.equal(parsed.error.code, "CSV_INVALID");
  }
  const wide = parseCsv(`${Array.from({ length: 65 }, () => "x").join(",")}\n`);
  assert.equal(wide.ok, false);
  const long = parseCsv("x\n".repeat(5_001));
  assert.equal(long.ok, false);
});

test("config: defaults, overrides and refusals", () => {
  const defaults = loadAiConfig({});
  assert.ok(defaults.ok);
  if (defaults.ok) {
    assert.equal(defaults.value.port, 44040);
    assert.equal(defaults.value.host, "127.0.0.1");
    assert.equal(defaults.value.network.chainId, "mechain_400-1");
    assert.equal(defaults.value.restUrl, "https://beta-hub-1317.explorer-testnet.me");
    assert.deepEqual(defaults.value.deployment, {});
    assert.equal(defaults.value.anthropicApiKey, undefined);
  }
  const set = loadAiConfig({
    AI_PORT: "44041",
    ME_CHAIN_ID: "me-chain",
    ME_REST_URL: "http://127.0.0.1:44060/",
    TAB_ROUNDS_ADDRESS: "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m",
    ANTHROPIC_API_KEY: "  ",
  });
  assert.ok(set.ok);
  if (set.ok) {
    assert.equal(set.value.port, 44041);
    assert.equal(set.value.network.chainId, "me-chain");
    assert.equal(set.value.restUrl, "http://127.0.0.1:44060");
    assert.deepEqual(set.value.deployment, { "tab-rounds": "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m" });
    assert.equal(set.value.anthropicApiKey, undefined, "a blank key is no key");
  }
  for (const [env, name] of [
    [{ ME_CHAIN_ID: "elsewhere-1" }, "ME_CHAIN_ID"],
    [{ AI_PORT: "http" }, "AI_PORT"],
    [{ AI_PORT: "70000" }, "AI_PORT"],
    [{ ME_REST_URL: "ftp://x" }, "ME_REST_URL"],
    [{ TAB_BOOK_ADDRESS: "other1qqqqqqq" }, "TAB_BOOK_ADDRESS"],
  ] as const) {
    const result = loadAiConfig(env);
    assert.equal(result.ok, false, name);
    if (!result.ok) assert.equal(result.error.details?.["variable"], name);
  }
});

/** A chain config whose REST reads answer from a table of URL fragments, recording the URLs asked. */
function recordedConfig(answers: Record<string, { status: number; body: unknown }>, fail = false) {
  const urls: string[] = [];
  const config = chainConfig("testnet", {
    restUrl: "https://rest.example",
    fetch: async (url) => {
      urls.push(url);
      if (fail) throw new TypeError("fetch failed");
      const hit = Object.entries(answers).find(([fragment]) => url.includes(fragment));
      const answer = hit === undefined ? { status: 404, body: { message: "not found" } } : hit[1];
      return { status: answer.status, text: async () => JSON.stringify(answer.body) };
    },
  });
  assert.ok(config.ok);
  return { config: config.ok ? config.value : (undefined as never), urls };
}

test("chain ME ID reader: the recorded testnet answers, in the explainer's shape", async () => {
  const answers: Record<string, { status: number; body: unknown }> = {};
  for (const [name, address] of Object.entries(didCheck.subjects)) {
    const recorded = didCheck.rest[name];
    if (recorded !== undefined) answers[`address=${address}`] = recorded;
  }
  const { config, urls } = recordedConfig(answers);
  const reader = chainMeIdReader(config);
  const known = await reader.read(didCheck.subjects["known_level_two"] ?? "");
  assert.ok(known.ok && known.value.found);
  if (known.ok && known.value.found) {
    assert.equal(known.value.record.kyc_level, 2);
    assert.equal(known.value.record.status, "active");
    assert.equal(known.value.record.region, "me_earth");
  }
  assert.equal(urls[0], `https://rest.example/metaearth/did/did?address=${didCheck.subjects["known_level_two"] ?? ""}`);
  assert.deepEqual(await reader.read(didCheck.subjects["fresh_random"] ?? ""), { ok: true, value: { found: false } });
  assert.deepEqual(await reader.read(didCheck.subjects["sub_account"] ?? ""), { ok: true, value: { found: false } });
  assert.equal((await reader.read("me1invalid")).ok, false);
});

test("chain ME ID reader: an unreachable endpoint is an error, never 'no ME ID'", async () => {
  const { config } = recordedConfig({}, true);
  const down = await chainMeIdReader(config).read("me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m");
  assert.equal(down.ok, false);
});

test("chain reader: smart queries and the block time, connecting on first use and again after a failure", async () => {
  let connects = 0;
  let up = false;
  const client = {
    smartQuery: async (contract: string, query: unknown) => ok({ contract, query }),
    comet: { status: async () => ({ syncInfo: { latestBlockTime: new Date("2026-12-11T00:00:05.123Z") } }) },
  };
  const reader = chainReader(async () => {
    connects += 1;
    return up ? ok(client as never) : err({ category: "UPSTREAM", code: "READ_FAILED", message: "rpc down", retryable: true });
  });
  assert.equal((await reader.smart("me1rounds", { round: { round_id: 3 } })).ok, false);
  up = true;
  assert.deepEqual(await reader.smart("me1rounds", { round: { round_id: 3 } }), { ok: true, value: { contract: "me1rounds", query: { round: { round_id: 3 } } } });
  assert.deepEqual(await reader.latestBlockTime(), { ok: true, value: 1_796_947_205 });
  assert.equal(connects, 2, "a failed connect is tried again; a good one is kept");
});

test("chain reader: a contract's cw2 version, read from the raw key contract_info", async () => {
  const stored: Record<string, string> = { me1book: '{"contract":"tab-book","version":"0.6.0"}' };
  const keys: string[] = [];
  const client = {
    smartQuery: async () => ok({}),
    rawQuery: async (address: string, key: Uint8Array) => {
      keys.push(new TextDecoder().decode(key));
      const found = stored[address];
      return ok(found === undefined ? null : new TextEncoder().encode(found));
    },
    comet: { status: async () => ({ syncInfo: { latestBlockTime: new Date(0) } }) },
  };
  const reader = chainReader(async () => ok(client as never));
  assert.deepEqual(await reader.contractVersion("me1book"), { ok: true, value: { contract: "tab-book", version: "0.6.0" } });
  assert.deepEqual(await reader.contractVersion("me1nothing"), { ok: true, value: null });
  assert.deepEqual(keys, ["contract_info", "contract_info"]);
  const down = chainReader(async () => err({ category: "UPSTREAM", code: "READ_FAILED", message: "rpc down", retryable: true }));
  assert.equal((await down.contractVersion("me1book")).ok, false, "an outage is an error, never 'no version'");
});

test("payment history from the indexer: paid before, never paid, and unknown", async () => {
  const urls: string[] = [];
  const answer = (status: number, body: unknown): Fetch => async (url) => (urls.push(url), new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
  const paid = indexerPaymentHistory({ baseUrl: "http://indexer.test/", fetch: answer(200, { payments: [{ txHash: "AB" }] }) });
  assert.deepEqual(await paid.paidBefore("me1from", "me1to"), { ok: true, value: true });
  assert.equal(urls[0], "http://indexer.test/payments?from=me1from&to=me1to&limit=1");
  const never = indexerPaymentHistory({ baseUrl: "http://indexer.test", fetch: answer(200, { payments: [] }) });
  assert.deepEqual(await never.paidBefore("me1from", "me1to"), { ok: true, value: false });
  for (const fetch of [answer(404, { error: {} }), answer(200, { rows: [] }), (async () => { throw new TypeError("down"); }) as Fetch]) {
    const unknown = await indexerPaymentHistory({ baseUrl: "http://indexer.test", fetch }).paidBefore("me1from", "me1to");
    assert.equal(unknown.ok, false, "anything else is unknown, never a first payment");
  }
});

test("cw2 versions over REST, as the web app reads them: the recorded testnet answers", async () => {
  // GET /cosmwasm/wasm/v1/contract/<book>/raw/Y29udHJhY3RfaW5mbw== on testnet answered this (2026-12-21), and {"data":null} for a key not stored.
  const BOOK = "me1mmcu5h7zfg9e7ptzqh8hfvaphr95etlr07cfqjt8jattjpklfpts8wfccq";
  const { config, urls } = recordedConfig({
    [`${BOOK}/raw/Y29udHJhY3RfaW5mbw%3D%3D`]: { status: 200, body: { data: "eyJjb250cmFjdCI6InRhYi1ib29rIiwidmVyc2lvbiI6IjAuNS4wIn0=" } },
    "/raw/": { status: 200, body: { data: null } },
  });
  assert.deepEqual(await contractVersion(restRawReader(config), BOOK), { ok: true, value: { contract: "tab-book", version: "0.5.0" } });
  assert.equal(urls[0], `https://rest.example/cosmwasm/wasm/v1/contract/${BOOK}/raw/Y29udHJhY3RfaW5mbw%3D%3D`);
  assert.deepEqual(await contractVersion(restRawReader(config), "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m"), { ok: true, value: null });
  const odd = recordedConfig({ "/raw/": { status: 200, body: { result: 1 } } });
  assert.equal((await restRawReader(odd.config).rawQuery(BOOK, new Uint8Array([1]))).ok, false, "another shape is an error, never 'nothing stored'");
  const down = recordedConfig({}, true);
  assert.equal((await restRawReader(down.config).rawQuery(BOOK, new Uint8Array([1]))).ok, false);
});
