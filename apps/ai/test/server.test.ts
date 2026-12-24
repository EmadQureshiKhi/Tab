/**
 * The HTTP surface, called directly (tests never listen on a port): health,
 * draft and explain, input validation, size limits, typed errors, and logs
 * that never carry the task records or the key.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { ME_TESTNET, err, ok, toBech32, type Result } from "@tabai/shared";
import type { ChainReader } from "@trytabai/explain";

import { memoryLogger } from "../src/log.js";
import { MAX_BODY_BYTES, MAX_CSV_CHARS, MAX_DRAFT_BODY_BYTES, MAX_MERKLE_CSV_CHARS, createAiApp } from "../src/server.js";
import type { GuardOptions } from "../src/guard.js";
import { DRAFT_REQUEST, FAKE_KEY, FakeMeIds, PEOPLE, RECORDED, messageWith, mockAnthropic } from "./helpers.js";

const BOOK = toBech32("me", Uint8Array.from({ length: 32 }, (_, index) => index + 1));
const VAULT = toBech32("me", Uint8Array.from({ length: 32 }, (_, index) => index + 40));
const noChain: ChainReader = { smart: async () => ok({}) };

/** The shared token every test request carries, and a guard generous enough not to interfere. */
const TOKEN = "test-token-that-is-long-enough-0001";
const GUARD: GuardOptions = { token: TOKEN, allowedOrigins: ["http://localhost:44000"], perMinute: { "/draft": 1_000, "/explain": 1_000 }, perDay: { "/draft": 1_000, "/explain": 1_000 }, clientIp: () => "203.0.113.7" };

function app(options: { model?: ReturnType<typeof mockAnthropic> | null } = {}) {
  const model = options.model === undefined ? mockAnthropic(() => ({ status: 200, body: RECORDED })) : options.model;
  const log = memoryLogger();
  const meIds = new FakeMeIds();
  const claude = model?.client ?? null;
  const server = createAiApp({
    network: ME_TESTNET,
    drafter: { claude, meIds },
    explainer: { meIds, chain: noChain, deployment: { "tab-book": BOOK, "tab-vault": VAULT }, claude },
    log,
    guard: GUARD,
  });
  return { server, log, model };
}

const post = (server: ReturnType<typeof app>["server"], path: string, body: unknown, headers: Record<string, string> = { "content-type": "application/json" }) =>
  server.request(path, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

test("GET /health says what is configured", async () => {
  const { server } = app();
  const response = await server.request("/health");
  assert.equal(response.status, 200);
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body["status"], "ok");
  assert.equal(body["chain_id"], "mechain_400-1");
  assert.equal(body["model"], "claude-opus-5-5");
  assert.equal(body["ai_configured"], true);
  assert.deepEqual(body["contracts"], { "tab-book": true, "tab-registry": false, "tab-bond": false, "tab-rounds": false, "tab-vault": true });
  const unconfigured = (await (await app({ model: null }).server.request("/health")).json()) as Record<string, unknown>;
  assert.equal(unconfigured["ai_configured"], false);
});

test("POST /draft returns the checked proposal and logs only hashes and counts", async () => {
  const { server, log, model } = app();
  const response = await post(server, "/draft", DRAFT_REQUEST);
  assert.equal(response.status, 200);
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal((body["lines"] as unknown[]).length, 7);
  assert.equal((body["flagged"] as unknown[]).length, 2);
  for (const key of ["records_hash", "draft_hash", "split_hash", "messages", "draft", "allocated", "unallocated"]) assert.ok(key in body, key);
  assert.equal(model?.requests.length, 1);
  const logged = log.lines.join("\n");
  assert.match(logged, /"event":"draft"/);
  assert.match(logged, new RegExp(String(body["records_hash"])));
  assert.doesNotMatch(logged, /Planned the December beach|Coordinated volunteers|me1l0humnt28/, "no task-record content in logs");
  assert.doesNotMatch(logged, new RegExp(FAKE_KEY), "the key is never logged");
});

test("POST /draft refuses invalid input with typed errors", async () => {
  const { server, model } = app();
  const cases: [unknown, string][] = [
    [{ ...DRAFT_REQUEST, csv: "" }, "csv"],
    [{ ...DRAFT_REQUEST, rule: "   " }, "rule"],
    [{ ...DRAFT_REQUEST, rule: "equal\u0000shares" }, "rule"],
    [{ ...DRAFT_REQUEST, pool: "0" }, "pool"],
    [{ ...DRAFT_REQUEST, pool: "1.5" }, "pool"],
    [{ ...DRAFT_REQUEST, pool: 200000000 }, "pool"],
    [{ ...DRAFT_REQUEST, denom: "uusdt" }, "denom"],
    [{ ...DRAFT_REQUEST, region: "Kenya" }, "region"],
    [{ ...DRAFT_REQUEST, min_kyc: 0 }, "min_kyc"],
    [{ ...DRAFT_REQUEST, round_id: 1.5 }, "round_id"],
    [{ ...DRAFT_REQUEST, split_version: 0 }, "split_version"],
    [{ ...DRAFT_REQUEST, approve: true }, "body"],
    [{ ...DRAFT_REQUEST, csv: "x".repeat(256 * 1024 + 1) }, "csv"],
  ];
  for (const [body, field] of cases) {
    const response = await post(server, "/draft", body);
    assert.equal(response.status, 400, field);
    const error = ((await response.json()) as { error: { code: string; message: string; category: string } }).error;
    assert.equal(error.code, "BODY_INVALID", field);
    assert.equal(error.category, "VALIDATION");
    assert.ok(error.message.startsWith(field), `${field}: ${error.message}`);
  }
  assert.equal(model?.requests.length, 0, "no model call for invalid input");
});

test("POST /draft refuses other media types, broken JSON and oversized bodies", async () => {
  const { server } = app();
  const text = await post(server, "/draft", "csv=1", { "content-type": "application/x-www-form-urlencoded" });
  assert.equal(text.status, 415);
  const broken = await post(server, "/draft", "{not json");
  assert.equal(broken.status, 400);
  assert.equal(((await broken.json()) as { error: { code: string } }).error.code, "BODY_NOT_JSON");
  const huge = await post(server, "/draft", { ...DRAFT_REQUEST, csv: "a".repeat(MAX_DRAFT_BODY_BYTES) });
  assert.equal(huge.status, 413);
  assert.equal(((await huge.json()) as { error: { code: string } }).error.code, "BODY_TOO_LARGE");
  const hugeExplain = await post(server, "/explain", { contract: BOOK, kind: "tab-book", sender: PEOPLE.amina, msg: { pad: "a".repeat(MAX_BODY_BYTES) } });
  assert.equal(hugeExplain.status, 413, "other routes keep the 512 KiB limit");
  // Records past the lines-mode cap fit only a Merkle-mode draft.
  const long = `${DRAFT_REQUEST.csv}${"x".repeat(MAX_CSV_CHARS)}
`;
  const tooLong = await post(server, "/draft", { ...DRAFT_REQUEST, csv: long });
  assert.equal(tooLong.status, 400);
  assert.match(((await tooLong.json()) as { error: { message: string } }).error.message, /use mode "merkle"/);
  const merkleTooLong = await post(server, "/draft", { ...DRAFT_REQUEST, mode: "merkle", csv: "a".repeat(MAX_MERKLE_CSV_CHARS + 1) });
  assert.equal(merkleTooLong.status, 400);
  const badMode = await post(server, "/draft", { ...DRAFT_REQUEST, mode: "tree" });
  assert.equal(badMode.status, 400);
});

test("POST /draft maps drafter failures to their status", async () => {
  const unconfigured = await post(app({ model: null }).server, "/draft", DRAFT_REQUEST);
  assert.equal(unconfigured.status, 503);
  assert.equal(((await unconfigured.json()) as { error: { code: string } }).error.code, "AI_UNCONFIGURED");
  const refusing = app({ model: mockAnthropic(() => ({ status: 200, body: messageWith("", { content: [], stop_reason: "refusal" }) })) });
  const refused = await post(refusing.server, "/draft", DRAFT_REQUEST);
  assert.equal(refused.status, 502);
  assert.equal(((await refused.json()) as { error: { code: string } }).error.code, "MODEL_REFUSED");
  assert.match(refusing.log.lines.join("\n"), /"event":"draft_failed".*"code":"MODEL_REFUSED"/);
});

test("POST /explain returns the deterministic explanation", async () => {
  const { server, model } = app();
  const response = await post(server, "/explain", { contract: BOOK, kind: "tab-book", sender: PEOPLE.amina, msg: { register_owner: {} } });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { explanation: { status: string; sentence: string; canonical: { message_hash: string } }; ai_summary: unknown };
  assert.equal(body.explanation.status, "explained");
  assert.equal(body.explanation.sentence, "You register this address as the owner of ME ID 3100000000001 on Tab.");
  assert.match(body.explanation.canonical.message_hash, /^[0-9a-f]{64}$/);
  assert.equal(body.ai_summary, null);
  assert.equal(model?.requests.length, 0, "no model call unless asked");
});

test("POST /explain follows the version the book reports, and says so when it cannot read it", async () => {
  const sheet = async (version: Result<{ contract: string; version: string } | null>) => {
    const log = memoryLogger();
    const meIds = new FakeMeIds();
    const agent = { address: PEOPLE.amina, did: "3100000000001", label: "bot", caps: [], expiry: 2_000_000_000, revoked: false };
    const owner = { did: "3100000000001", main: PEOPLE.amina, guardian: null, frozen: false, registered_at: 1, delinquent_tabs: 0 };
    const config = { registry: VAULT, bond: VAULT, curation: VAULT, treasury: VAULT, vault: null, pending_vault: null, protocol_fee_bps: 50, claim_max_age_secs: 300, response_window_secs: 120, escalation_window_secs: 120, ruling_window_secs: 300, dispute_cap_bps: 2000, max_open_disputes: 16, min_settlement_window_secs: 300, min_dispute_window_secs: 240 };
    const chain: ChainReader = {
      smart: async (_contract, query) => ok("agent" in query ? { agent } : "owner_by_address" in query ? { owner } : config),
      contractVersion: async () => version,
    };
    const server = createAiApp({ network: ME_TESTNET, drafter: { claude: null, meIds }, explainer: { meIds, chain, deployment: { "tab-book": BOOK }, claude: null }, log, guard: GUARD });
    const response = await post(server, "/explain", { contract: BOOK, kind: "tab-book", sender: PEOPLE.amina, msg: { revoke_agent: { agent: PEOPLE.amina } } });
    return ((await response.json()) as { explanation: { sentence: string; complete: boolean; warnings: { code: string }[] } }).explanation;
  };
  const older = await sheet(ok({ contract: "tab-book", version: "0.5.0" }));
  assert.match(older.sentence, /it can no longer be charged/);
  const newer = await sheet(ok({ contract: "tab-book", version: "0.6.0" }));
  assert.match(newer.sentence, /it can sign no new charges, a call it signed before now can still be recorded while its claim is fresh \(up to 5 minutes\)/);
  const unread = await sheet(err({ category: "UPSTREAM", code: "RPC_TIMEOUT", message: "the node did not answer in time", retryable: true }));
  assert.equal(unread.complete, false);
  assert.ok(unread.warnings.some((warning) => warning.code === "VERSION_UNKNOWN"));
});

test("POST /explain refuses to explain what it cannot, and a network it does not read", async () => {
  const { server } = app();
  const unknown = (await (await post(server, "/explain", { contract: BOOK, kind: "tab-book", sender: PEOPLE.amina, msg: { drain: {} } })).json()) as {
    explanation: { status: string; sentence: string };
  };
  assert.equal(unknown.explanation.status, "cannot_explain");
  assert.equal(unknown.explanation.sentence, "Tab cannot explain this message. Do not sign it blindly.");
  const mainnet = await post(server, "/explain", { chain_id: "me-chain", contract: BOOK, kind: "tab-book", sender: PEOPLE.amina, msg: { unfreeze: {} } });
  assert.equal(mainnet.status, 400);
  assert.equal(((await mainnet.json()) as { error: { code: string } }).error.code, "NETWORK_MISMATCH");
  const badKind = await post(server, "/explain", { contract: BOOK, kind: "tab-probe", sender: PEOPLE.amina, msg: {} });
  assert.equal(badKind.status, 400);
});

test("POST /explain explains Tab Vault messages (phase two) and never shows a projected yield", async () => {
  const { server } = app();
  const response = await post(server, "/explain", { contract: VAULT, kind: "tab-vault", sender: PEOPLE.amina, msg: { request_redeem: { shares: "1000" } } });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { explanation: { status: string; contract: string; sentence: string } };
  assert.notEqual(body.explanation.status, "cannot_explain");
  assert.equal(body.explanation.contract, "tab-vault");
  assert.doesNotMatch(JSON.stringify(body), /\b(APY|APR|yield of|expected return)\b/i);
});

test("POST /explain adds the AI paragraph only when every number is copied", async () => {
  const request = { contract: BOOK, kind: "tab-book", sender: PEOPLE.amina, msg: { register_owner: {} }, ai_summary: true };
  const good = app({ model: mockAnthropic(() => ({ status: 200, body: messageWith({ paragraph: "You become the Tab owner of ME ID 3100000000001; nothing is paid." }) })) });
  const accepted = (await (await post(good.server, "/explain", request)).json()) as { ai_summary: { status: string; label: string; text: string } };
  assert.deepEqual(accepted.ai_summary, {
    status: "accepted",
    label: "AI-written summary",
    text: "You become the Tab owner of ME ID 3100000000001; nothing is paid.",
    served_by: "claude-opus-5-5",
  });
  const body = good.model?.requests[0]?.body ?? {};
  assert.equal((body["output_config"] as { effort: string }).effort, "low");
  assert.equal(body["fallbacks"], "default");

  const inventive = app({ model: mockAnthropic(() => ({ status: 200, body: messageWith({ paragraph: "You will earn 12% a year from this." }) })) });
  const dropped = (await (await post(inventive.server, "/explain", request)).json()) as { explanation: { status: string }; ai_summary: { status: string; reason: string } };
  assert.equal(dropped.explanation.status, "explained", "the explanation stands without the paragraph");
  assert.equal(dropped.ai_summary.status, "dropped");
  assert.match(dropped.ai_summary.reason, /12%/);
  assert.equal(JSON.stringify(dropped).includes("earn"), false, "a dropped paragraph is never shown");

  const extraField = app({ model: mockAnthropic(() => ({ status: 200, body: messageWith({ paragraph: "Fine.", verdict: "sign" }) })) });
  const shaped = (await (await post(extraField.server, "/explain", request)).json()) as { ai_summary: { status: string } };
  assert.equal(shaped.ai_summary.status, "dropped");

  const offline = (await (await post(app({ model: null }).server, "/explain", request)).json()) as { ai_summary: { status: string } };
  assert.equal(offline.ai_summary.status, "unavailable");
});

test("POST /explain checks deadlines against the chain's time, and says so when it cannot read it", async () => {
  const request = {
    contract: BOOK,
    kind: "tab-book",
    sender: PEOPLE.amina,
    msg: {
      add_agent: {
        agent: "me1nghs3x9cma3sjug767xrxvlycavd2v9y86rny9",
        pubkey: "A2CKwP7AiiUigRIByeG7d0AYYTy1/fxw2nMwX0zFJjfL",
        caps: [],
        expiry: 1_797_120_000,
        label: "bot",
        signature: "A".repeat(86) + "==",
      },
    },
  };
  const explainWith = async (latestBlockTime: () => Promise<Result<number>>) => {
    const meIds = new FakeMeIds();
    const server = createAiApp({
      network: ME_TESTNET,
      drafter: { claude: null, meIds },
      explainer: { meIds, chain: { ...noChain, latestBlockTime }, deployment: { "tab-book": BOOK }, claude: null },
      log: memoryLogger(),
      guard: GUARD,
    });
    return ((await (await post(server, "/explain", request)).json()) as { explanation: { complete: boolean; warnings: { code: string }[] } }).explanation;
  };
  const late = await explainWith(async () => ok(1_797_120_100));
  assert.ok(late.warnings.some((warning) => warning.code === "TIME_PASSED"), "an expiry in the past is caught at block time");
  const blind = await explainWith(async () => err({ category: "UPSTREAM", code: "BLOCK_TIME_UNREADABLE", message: "no block", retryable: true }));
  assert.equal(blind.complete, false);
  assert.ok(blind.warnings.some((warning) => warning.code === "TIME_UNCHECKED"));
  assert.ok(!blind.warnings.some((warning) => warning.code === "TIME_PASSED"));
});

test("unknown routes answer a typed 404", async () => {
  const response = await app().server.request("/nope");
  assert.equal(response.status, 404);
  assert.equal(((await response.json()) as { error: { code: string } }).error.code, "ROUTE_NOT_FOUND");
});

test("POST /draft refuses another network's chain_id and echoes its own", async () => {
  const { server, model } = app();
  const mainnet = await post(server, "/draft", { ...DRAFT_REQUEST, chain_id: "me-chain" });
  assert.equal(mainnet.status, 400);
  assert.equal(((await mainnet.json()) as { error: { code: string } }).error.code, "NETWORK_MISMATCH");
  assert.equal(model?.requests.length, 0, "the model was not asked");
  const own = await post(server, "/draft", { ...DRAFT_REQUEST, chain_id: "mechain_400-1" });
  assert.equal(own.status, 200);
  const body = (await own.json()) as Record<string, unknown>;
  assert.equal(body["chain_id"], "mechain_400-1");
  assert.ok("draft_hash" in body);
});
