/**
 * The connect request: its exact text, who may sign it, everything it refuses,
 * a site's proof of its origin, and the code a person types.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { keccak256, sha256 } from "@cosmjs/crypto";
import { fromHex, toBase64, toHex } from "@cosmjs/encoding";

import {
  accountName,
  APP_LABEL,
  CONNECT_CODE_LETTERS,
  CONNECT_DOMAIN,
  CONNECT_ENDING_SECS,
  connectUrlProblem,
  endedByWebsite,
  MeKey,
  planLabel,
  readConnectCode,
  readConnectRequest,
  showConnectCode,
  signConnectOrigin,
  signConnectRequest,
  verifyConnectOrigin,
  verifyConnectRequest,
  writeConnectRequest,
} from "../dist/index.js";

const value = (result) => {
  assert.ok(result.ok, result.ok ? "" : result.error.message);
  return result.value;
};
const key = (byte, kind) => value(MeKey.fromPrivateKey(fromHex(byte.repeat(32)), kind === undefined ? {} : { kind }));
const OPERATOR = key("11");
const CUSTOMER = key("22");
const BOOK = "me1w6d3laf8pz4t9y77a96f5lewfuv0vltl79cu2g9zzjypste6dyxs6wlc0s";

export const appRequest = (over = {}) => ({
  chainId: "mechain_400-1",
  book: BOOK,
  kind: "app",
  signer: OPERATOR.address,
  service: "shop.example",
  services: null,
  key: toBase64(CUSTOMER.pubkey),
  name: null,
  account: "ada@example.com",
  caps: [{ denom: "umec", max: "5000000" }],
  lasts: 90 * 86_400,
  plan: null,
  answerUrl: "https://shop.example/tab/answer",
  returnUrl: "https://shop.example/account",
  ref: "c2VhbGVk",
  issuedAt: 1_800_000_000,
  expiresAt: 1_800_000_900,
  nonce: "abcdefghij_-0123",
  ...over,
});
const PLAN = { id: "pro", tool: "plan.pro", unitPrice: "500000", denom: "umec", every: "month", payments: 12, startsAt: null };
const planRequest = (over = {}, plan = {}) => appRequest({ kind: "plan", lasts: null, caps: [{ denom: "umec", max: "6000000" }], plan: { ...PLAN, ...plan }, ...over });
const agentRequest = (over = {}) =>
  appRequest({ kind: "agent", signer: CUSTOMER.address, service: null, services: ["tab.explain"], name: "research bot", account: null, answerUrl: null, returnUrl: null, ref: null, ...over });

const refused = (request, words) => {
  const result = readConnectRequest(JSON.stringify(request));
  assert.equal(result.ok, false, `accepted: ${JSON.stringify(request)}`);
  assert.match(result.error.message, words);
};

test("the text keeps one order of fields, and reads back as it was written", () => {
  for (const request of [appRequest(), planRequest(), agentRequest()]) {
    const payload = value(writeConnectRequest(request));
    const shuffled = Object.fromEntries(Object.entries(request).reverse());
    if (request.plan !== null) shuffled.plan = Object.fromEntries(Object.entries(request.plan).reverse());
    assert.equal(value(writeConnectRequest(shuffled)), payload);
    assert.deepEqual(value(readConnectRequest(payload)), request);
  }
  assert.match(value(writeConnectRequest(appRequest())), /^\{"chainId":"mechain_400-1","book":"me1w6d3/);
});

test("both key styles sign the exact text, and only the signer's key verifies it", () => {
  for (const kind of ["secp256k1", "ethsecp256k1"]) {
    const operator = key("11", kind);
    const payload = value(writeConnectRequest(appRequest({ signer: operator.address })));
    const signature = value(signConnectRequest(payload, operator));
    const bytes = new TextEncoder().encode(`${CONNECT_DOMAIN}\n${payload}`);
    assert.equal(toHex(signature), toHex(operator.signDigest(kind === "ethsecp256k1" ? keccak256(bytes) : sha256(bytes))));
    assert.equal(value(verifyConnectRequest(payload, operator.pubkey, signature)).signer, operator.address);

    const other = key("33", kind);
    assert.equal(signConnectRequest(payload, other).ok, false);
    assert.equal(verifyConnectRequest(payload, other.pubkey, signature).ok, false);
    assert.equal(verifyConnectRequest(payload.replace("5000000", "6000000"), operator.pubkey, signature).ok, false);
    // The same words written another way are another text.
    assert.equal(verifyConnectRequest(payload.replace(",", ", "), operator.pubkey, signature).ok, false);
    for (const bad of [signature.slice(1), new Uint8Array(64), new Uint8Array(64).fill(255)]) assert.equal(verifyConnectRequest(payload, operator.pubkey, bad).ok, false);
    assert.equal(verifyConnectRequest(payload, new Uint8Array(33), signature).ok, false);
  }
  // The style is the signer's address, so the other style of the same key is another signer.
  const payload = value(writeConnectRequest(appRequest()));
  assert.equal(signConnectRequest(payload, key("11", "ethsecp256k1")).ok, false);
});

test("a request with a field too many, too few or of the wrong kind is refused", () => {
  refused({ ...appRequest(), extra: 1 }, /exactly/);
  const { ref: _, ...short } = appRequest();
  refused(short, /exactly/);
  refused([appRequest()], /exactly/);
  refused(null, /exactly/);
  assert.equal(readConnectRequest("{").ok, false);
  assert.match(readConnectRequest(JSON.stringify(appRequest({ account: "x".repeat(5000) }))).error.message, /at most 4096 bytes/);
  refused(appRequest({ chainId: "cosmoshub-4" }), /chainId/);
  refused(appRequest({ book: "me1abc" }), /book/);
  refused(appRequest({ kind: "other" }), /kind/);
  refused(appRequest({ signer: "x" }), /signer/);
  refused(appRequest({ service: "X" }), /service/);
  refused(appRequest({ key: "AA==" }), /key/);
  refused(appRequest({ key: `${toBase64(CUSTOMER.pubkey)}\n` }), /key/);
  refused(appRequest({ nonce: "short" }), /nonce/);
  refused(appRequest({ ref: "not base64url!" }), /ref/);
});

test("the customer's key is never the operator's own", () => {
  refused(appRequest({ key: toBase64(OPERATOR.pubkey) }), /key of its own for each customer/);
});

test("amounts are whole numbers above zero that the book can hold, in a currency of the network", () => {
  for (const max of ["0", "-1", "1.5", "01", 5, "340282366920938463463374607431768211456"]) refused(appRequest({ caps: [{ denom: "umec", max }] }), /cap/);
  refused(appRequest({ caps: [{ denom: "uatom", max: "5" }] }), /denom/);
  // USDT is on Mainnet only.
  refused(appRequest({ caps: [{ denom: "uusdt", max: "5" }] }), /denom/);
  assert.equal(readConnectRequest(JSON.stringify(appRequest({ chainId: "me-chain", caps: [{ denom: "uusdt", max: "5" }] }))).ok, true);
  refused(appRequest({ caps: [] }), /caps/);
  refused(appRequest({ caps: [{ denom: "umec", max: "5" }, { denom: "umec", max: "5" }] }), /one entry/);
  const both = [{ denom: "umec", max: "5" }, { denom: "uusdt", max: "5" }];
  assert.equal(readConnectRequest(JSON.stringify(agentRequest({ chainId: "me-chain", caps: both }))).ok, true);
  refused(agentRequest({ caps: [both[0], both[0]] }), /twice/);
});

test("times: good for fifteen minutes at most, and a bounded life", () => {
  refused(appRequest({ expiresAt: 1_800_000_901 }), /900 seconds/);
  refused(appRequest({ expiresAt: 1_800_000_000 }), /900 seconds/);
  refused(appRequest({ issuedAt: 0 }), /unix seconds/);
  for (const lasts of [299, 366 * 86_400 + 1, 400.5, null]) refused(appRequest({ lasts }), /lasts/);
});

test("a plan's cap is its price times its payments, and its terms are bounded", () => {
  assert.equal(readConnectRequest(JSON.stringify(planRequest())).ok, true);
  refused(planRequest({ caps: [{ denom: "umec", max: "6000001" }] }), /price times its payments/);
  refused(planRequest({ lasts: 86_400 }), /lasts is null/);
  refused(appRequest({ plan: PLAN }), /only a plan/);
  refused(planRequest({ plan: null }), /a plan has exactly/);
  refused(planRequest({}, { every: 59 }), /period/);
  refused(planRequest({}, { every: "fortnight" }), /period/);
  refused(planRequest({}, { payments: 121 }), /payments/);
  refused(planRequest({}, { id: "Pro plan" }), /id/);
  refused(planRequest({}, { startsAt: "soon" }), /startsAt/);
  assert.equal(readConnectRequest(JSON.stringify(planRequest({}, { startsAt: 1_800_100_000 }))).ok, true);
  for (const startsAt of [1_800_000_000 + 368 * 86_400, 9_007_199_254_740_991]) refused(planRequest({}, { startsAt }), /within a year/);
  // The terms go on chain as the key's label, which takes 64 bytes.
  const long = { id: "a".repeat(20), unitPrice: "123456789012345678901234567", payments: 120 };
  refused(planRequest({ caps: [{ denom: "umec", max: (BigInt(long.unitPrice) * 120n).toString() }] }, long), /shorter id/);
});

test("an agent signs for itself, says its name, and sends no browser anywhere", () => {
  assert.equal(readConnectRequest(JSON.stringify(agentRequest())).ok, true);
  assert.equal(readConnectRequest(JSON.stringify(agentRequest({ services: null }))).ok, true);
  refused(agentRequest({ signer: OPERATOR.address }), /signs its own request/);
  refused(agentRequest({ service: "tab.explain" }), /no service of its own/);
  refused(agentRequest({ services: [] }), /1 to 32/);
  refused(agentRequest({ services: ["a.b", "a.b"] }), /twice/);
  refused(agentRequest({ name: null }), /name/);
  refused(agentRequest({ name: "é".repeat(33) }), /64 bytes/);
  // The labels of a website's keys, which a person's list tells websites by.
  for (const name of [APP_LABEL, planLabel({ id: "pro", denom: "umec", unitPrice: 5_000_000n, every: "month", payments: 12 })]) refused(agentRequest({ name }), /gives a website's key/);
  // Nor one that only looks like such a label: the page a person signs on would speak of a website.
  for (const name of ["Plan pro: 200 x 5 MEC / month", "Plan pro: 12 x 5 MEC / 30s", "Plan pro: 12 x 0 MEC / month"]) refused(agentRequest({ name }), /gives a website's key/);
  assert.equal(readConnectRequest(JSON.stringify(agentRequest({ name: "Plan my trip" }))).ok, true);
  refused(agentRequest({ answerUrl: "https://shop.example/x" }), /no answerUrl/);
  // It would read as a website's word for its customer.
  refused(agentRequest({ account: "ada@example.com" }), /names no account/);
  refused(appRequest({ name: "shop" }), /only an agent/);
  refused(appRequest({ services: ["a.b"] }), /only an agent/);
});

test("text that hides or turns around what stands beside it is refused", () => {
  for (const account of ["", " ada", "ada\nPay now", "ada\u202Emoc", "a\u200Bda", "\u2066ada", "ada\u0000", "\ud800", "ada\u2028x", "\u200d\u202e", "\u200d", "\u3164", "\u2800\ufe0f", `a${"\u0301".repeat(5)}`, `a${"\u0301\u200d".repeat(5)}`]) refused(appRequest({ account }), /account/);
  for (const account of [null, "ada@example.com", "Élodie", "علی‌رضا", "山田 太郎", "👩‍💻 dev", "Nguyễn Thị Ánh".normalize("NFD"), "שָׁלוֹם", "ที่นี่"]) assert.equal(readConnectRequest(JSON.stringify(appRequest({ account }))).ok, true, String(account));
});

test("an account's name is put in the shape a request can carry", () => {
  const shapes = [
    ["ada@example.com", "ada@example.com"],
    ["  Ada\n Lovelace\t", "Ada Lovelace"],
    ["ada\u202Emoc", "ada moc"],
    ["\ud800ada", "ada"],
    ["علی‌رضا", "علی‌رضا"],
    ["\u200b\u2066 ", null],
    ["\u200d", null],
    ["\u3164\u2800", null],
    ["", null],
    ["a".repeat(64), "a".repeat(64)],
    ["a".repeat(65), `${"a".repeat(63)}…`],
    [`${"a".repeat(62)} b${"c".repeat(9)}`, `${"a".repeat(62)}…`],
    ["👩‍💻".repeat(40), undefined],
    [`a${"\u0301".repeat(40)}b`, `a${"\u0301".repeat(4)}b`],
  ];
  for (const [text, name] of shapes) {
    const shown = accountName(text);
    if (name !== undefined) assert.equal(shown, name, JSON.stringify(text));
    // Whatever comes out, a request takes it.
    assert.equal(readConnectRequest(JSON.stringify(appRequest({ account: shown }))).ok, true, JSON.stringify(text));
  }
});

test("a browser is sent only to a public website, and both addresses are on one", () => {
  const fine = (use, url, chainId = "me-chain") => assert.equal(connectUrlProblem(use, url, chainId), undefined, url);
  const bad = (use, url, chainId = "mechain_400-1") => assert.notEqual(connectUrlProblem(use, url, chainId), undefined, url);
  fine("answerUrl", "https://shop.example/tab/answer?x=1");
  fine("answerUrl", "https://shop.example:8443/tab");
  for (const url of [
    "http://shop.example/tab",
    "https://localhost/tab",
    "https://127.0.0.1/tab",
    "https://192.168.1.1/",
    "https://0x7f.1/",
    "https://[::1]/",
    "https://router/",
    "https://printer.local/",
    "https://localhost./tab",
    "https://printer.local./",
    "https://router./",
    "https://a.internal/",
    "https://user:pass@shop.example/",
    "https://shop.example/#x",
    "javascript:alert(1)",
    "ftp://shop.example/",
    "/tab",
    `https://shop.example/${"x".repeat(512)}`,
  ])
    bad("answerUrl", url);
  fine("returnUrl", "http://localhost:44100/account", "mechain_400-1");
  bad("returnUrl", "http://localhost:44100/account", "me-chain");
  bad("returnUrl", "http://shop.example/");
  refused(appRequest({ returnUrl: "https://other.example/" }), /same site/);
});

test("only the key of the request shows a site's origin, for that request and that challenge", () => {
  const proof = { chainId: "mechain_400-1", origin: "https://shop.example", service: "shop.example", request: "abcdefghij_-0123", challenge: "0123456789abcdef" };
  const signature = value(signConnectOrigin(proof, CUSTOMER));
  assert.equal(verifyConnectOrigin(proof, CUSTOMER.pubkey, signature), true);
  assert.equal(verifyConnectOrigin(proof, OPERATOR.pubkey, signature), false);
  for (const [field, other] of [["chainId", "me-chain"], ["origin", "https://evil.example"], ["service", "evil.example"], ["request", "abcdefghij_-0124"], ["challenge", "0123456789abcdeg"]]) {
    assert.equal(verifyConnectOrigin({ ...proof, [field]: other }, CUSTOMER.pubkey, signature), false, field);
  }
  assert.equal(signConnectOrigin({ ...proof, challenge: "x" }, CUSTOMER).ok, false);
  assert.equal(signConnectOrigin({ ...proof, origin: "https://a\nhttps://b" }, CUSTOMER).ok, false);
});

test("an approval the website ended is told by its last second, and only once that is near", () => {
  const now = 1_800_000_000;
  assert.equal(endedByWebsite(now + CONNECT_ENDING_SECS + 1, now), true);
  assert.equal(endedByWebsite(now - 86_401, now), true);
  assert.equal(endedByWebsite(now + CONNECT_ENDING_SECS, now), false, "an even second is an approval's own end");
  assert.equal(endedByWebsite(now + 86_401, now), false, "one that goes on for a day was ended by nobody");
});

test("a code is read however it is typed", () => {
  assert.equal(CONNECT_CODE_LETTERS.length, 32);
  assert.equal(showConnectCode("K7QF2MXP"), "K7QF-2MXP");
  for (const typed of ["K7QF2MXP", "k7qf-2mxp", " K7QF 2MXP ", "k7 qf-2m xp"]) assert.equal(readConnectCode(typed), "K7QF2MXP");
  assert.equal(readConnectCode("oil0-0000"), "01100000");
  for (const typed of ["", "K7QF2MX", "K7QF2MXPA", "K7QF2MXU", "K7QF/2MX"]) assert.equal(readConnectCode(typed), undefined, typed);
});
