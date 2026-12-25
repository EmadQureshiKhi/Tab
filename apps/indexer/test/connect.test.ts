/**
 * The relay of connect requests end to end: real signatures, a real database,
 * the real routes and limits, and a clock the tests move.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { MeKey, signAddAgentConsent, signConnectRequest, writeConnectRequest, type ConnectRequest } from "@tabai/chain";
import { ME_MAINNET, ME_TESTNET, type MeNetwork } from "@tabai/shared";

import { createApi } from "../src/api.js";
import { forgetRequests, MAX_PEOPLE } from "../src/connect/api.js";
import { CONNECT_ROUTES } from "../src/v1/connect-routes.js";
import * as s from "../src/v1/schemas.js";
import { CONTRACTS } from "./fake-chain.js";
import { postgresSkip } from "./pg.js";
import { A } from "./story.js";
import { indexed, status } from "./world.js";

const skip = await postgresSkip();
const T0 = 1_900_000_000;

const keyFrom = (seed: number, kind: "secp256k1" | "ethsecp256k1" = "secp256k1"): MeKey => {
  const key = MeKey.fromPrivateKey(new Uint8Array(32).fill(seed), { kind });
  if (!key.ok) throw new Error(key.error.message);
  return key.value;
};
const OPERATOR = keyFrom(1);
const CUSTOMER = keyFrom(2);
const READ_KEY = "a-read-key-of-the-tests";
const WRONG_KEY = "a-read-key-of-somebody";
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

let nonce = 0;
const request = (over: Partial<ConnectRequest> = {}): ConnectRequest => ({
  chainId: "mechain_400-1",
  book: CONTRACTS.book as string,
  kind: "app",
  signer: OPERATOR.address,
  service: A,
  services: null,
  key: Buffer.from(CUSTOMER.pubkey).toString("base64"),
  name: null,
  account: "ada@example.com",
  caps: [{ denom: "umec", max: "5000000" }],
  lasts: 86_400,
  plan: null,
  answerUrl: null,
  returnUrl: "https://shop.example/",
  ref: null,
  issuedAt: T0,
  expiresAt: T0 + 900,
  nonce: `nonce-of-the-tests-${(nonce += 1)}`,
  ...over,
});
const agentRequest = (seed: number, over: Partial<ConnectRequest> = {}): ConnectRequest => {
  const key = keyFrom(seed);
  return request({ kind: "agent", signer: key.address, service: null, key: Buffer.from(key.pubkey).toString("base64"), name: "a bot", account: null, returnUrl: null, ...over });
};

function body(from: ConnectRequest, key = OPERATOR, over: Record<string, unknown> = {}): Record<string, unknown> {
  const payload = writeConnectRequest(from);
  if (!payload.ok) throw new Error(payload.error.message);
  const signature = signConnectRequest(payload.value, key);
  return { payload: payload.value, publicKey: hex(key.pubkey), signature: signature.ok ? hex(signature.value) : "00".repeat(64), readKeyHash: sha(READ_KEY), ...over };
}

const consentFor = (did: string, key = CUSTOMER): string => {
  const signed = signAddAgentConsent({ chainId: "mechain_400-1", book: CONTRACTS.book as string, ownerDid: did }, key);
  if (!signed.ok) throw new Error(signed.error.message);
  return hex(signed.value);
};

interface Answer {
  readonly status: number;
  readonly data: Record<string, unknown>;
  readonly code: string | undefined;
  readonly message: string | undefined;
  readonly headers: Headers;
}

async function world(options: { network?: MeNetwork; perMinute?: number } = {}) {
  const { sql, chain } = await indexed();
  await sql`UPDATE indexer.service SET operator = ${OPERATOR.address}, tier = 'permissionless', paused = false WHERE service_id = ${A}`;
  const clock = { at: T0 };
  const app = createApi({
    sql,
    network: options.network ?? ME_TESTNET,
    status: () => status(chain.height),
    v1: { perMinute: options.perMinute ?? 1_000_000, contracts: CONTRACTS, trustProxy: true, nowMs: () => clock.at * 1000 },
  });
  const ask = async (method: string, path: string, sent?: unknown, from: { readKey?: string; ip?: string } = {}): Promise<Answer> => {
    const response = await app.request(`/v1${path}`, {
      method,
      headers: { "x-forwarded-for": from.ip ?? "203.0.113.7", ...(from.readKey === undefined ? {} : { authorization: `Bearer ${from.readKey}` }) },
      ...(sent === undefined ? {} : { body: typeof sent === "string" ? sent : JSON.stringify(sent) }),
    });
    const answer = (await response.json()) as Record<string, unknown>;
    // Every answer is held to its published schema, failures too.
    const route = CONNECT_ROUTES.find((entry) => entry.method === method && new RegExp(`^${entry.path.replace(/\{\w+\}/g, "[^/]+")}$`).test(path));
    const parsed = (response.ok ? route?.answer : s.ErrorAnswer)?.safeParse(answer);
    assert.ok(parsed?.success, `${method} ${path}: ${JSON.stringify(parsed?.error?.issues.slice(0, 2))} in ${JSON.stringify(answer)}`);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const error = answer["error"] as { code: string; message: string } | undefined;
    return { status: response.status, data: (answer["data"] ?? {}) as Record<string, unknown>, code: error?.code, message: error?.message, headers: response.headers };
  };
  const create = async (from = request(), key = OPERATOR): Promise<string> => {
    const made = await ask("POST", "/connect/requests", body(from, key));
    assert.equal(made.status, 201, made.message);
    return made.data["code"] as string;
  };
  return { sql, app, clock, ask, create, end: () => sql.end() };
}

test("a request is left, opened, asked for and consented to", { skip }, async () => {
  const w = await world();
  try {
    const sent = body(request());
    const made = await w.ask("POST", "/connect/requests", sent);
    assert.equal(made.status, 201);
    assert.equal(made.data["expiresAt"], T0 + 900);
    const code = made.data["code"] as string;
    const path = `/connect/requests/${code}`;

    const fresh = await w.ask("GET", path, undefined, { readKey: READ_KEY });
    assert.deepEqual([fresh.data["status"], fresh.data["opened"], fresh.data["people"]], ["open", false, []], "its maker reading it does not open it");

    const seen = await w.ask("GET", path);
    assert.deepEqual([seen.data["payload"], seen.data["publicKey"], seen.data["signature"]], [sent["payload"], sent["publicKey"], sent["signature"]]);
    assert.equal(seen.data["people"], null, "who opened it is for its maker alone");

    assert.deepEqual((await w.ask("POST", `${path}/people`, { did: "2612010000001" })).data, { did: "2612010000001", signature: null });
    assert.deepEqual((await w.ask("POST", `${path}/people`, { did: "2612010000001" })).data, { did: "2612010000001", signature: null }, "asking twice is asking once");
    const waiting = await w.ask("GET", path, undefined, { readKey: READ_KEY });
    assert.deepEqual([waiting.data["opened"], waiting.data["people"]], [true, [{ did: "2612010000001", signature: null }]]);

    const signature = consentFor("2612010000001");
    assert.deepEqual((await w.ask("POST", `${path}/consents`, { did: "2612010000001", signature }, { readKey: READ_KEY })).data, { did: "2612010000001", signature });
    assert.deepEqual((await w.ask("GET", `${path}/people/2612010000001`)).data, { did: "2612010000001", signature });
    assert.equal((await w.ask("POST", `${path}/people`, { did: "2612010000001" })).data["signature"], signature, "a consent given is not lost by asking again");
  } finally {
    await w.end();
  }
});

test("only a service's operator asks for it, for this deployment, now", { skip }, async () => {
  const w = await world();
  const refused = async (sent: unknown, status: number, code: string): Promise<void> => {
    const answer = await w.ask("POST", "/connect/requests", sent);
    assert.deepEqual([answer.status, answer.code], [status, code], answer.message);
  };
  try {
    const good = body(request());
    await refused({ ...good, signature: `${"0".repeat(127)}1` }, 403, "SIGNATURE_INVALID");
    await refused({ ...good, payload: String(good["payload"]).replace("5000000", "9000000") }, 403, "SIGNATURE_INVALID");
    await refused({ ...good, publicKey: hex(CUSTOMER.pubkey) }, 403, "SIGNATURE_INVALID");
    await refused({ ...good, payload: "{}" }, 400, "INVALID_INPUT");
    await refused({ ...good, extra: true }, 400, "EXTRA_INVALID");
    await refused("not json", 400, "BODY_INVALID");
    const other = keyFrom(9);
    await refused(body(request({ signer: other.address }), other), 403, "OPERATOR_MISMATCH");
    await refused(body(request({ service: "no.such.service" })), 404, "SERVICE_NOT_FOUND");
    await refused(body(request({ chainId: "me-chain" })), 400, "PAYLOAD_INVALID");
    await refused(body(request({ book: CONTRACTS.registry as string })), 400, "PAYLOAD_INVALID");
    await refused(body(request({ issuedAt: T0 - 900, expiresAt: T0 })), 400, "PAYLOAD_INVALID");
    await refused(body(request({ issuedAt: T0 + 61, expiresAt: T0 + 900 })), 400, "PAYLOAD_INVALID");
    await w.sql`UPDATE indexer.service SET paused = true WHERE service_id = ${A}`;
    await refused(body(request()), 409, "SERVICE_PAUSED");
    assert.equal((await w.sql`SELECT count(*)::int AS n FROM indexer.connect_request`)[0]?.["n"], 0);
    // An operator with an EVM-style key signs as well as any other.
    const evm = keyFrom(1, "ethsecp256k1");
    await w.sql`UPDATE indexer.service SET paused = false, operator = ${evm.address} WHERE service_id = ${A}`;
    await w.create(request({ signer: evm.address }), evm);
  } finally {
    await w.end();
  }
});

test("on Mainnet only a reviewed service is asked for", { skip }, async () => {
  const w = await world({ network: ME_MAINNET });
  try {
    const sent = body(request({ chainId: "me-chain" }));
    assert.equal((await w.ask("POST", "/connect/requests", sent)).code, "SERVICE_NOT_CURATED");
    // An agent names its services, and one that was not reviewed gets nobody's key through it either.
    const bot = async (services: string[] | null) => w.ask("POST", "/connect/requests", body(agentRequest(20, { chainId: "me-chain", services }), keyFrom(20)));
    assert.equal((await bot(null)).code, "SERVICES_UNNAMED");
    assert.equal((await bot([A])).code, "SERVICE_NOT_CURATED");
    await w.sql`UPDATE indexer.service SET tier = 'curated' WHERE service_id = ${A}`;
    assert.equal((await w.ask("POST", "/connect/requests", sent)).status, 201);
    assert.equal((await bot([A])).status, 201);
    assert.match((await bot([A, "no.such.service"])).message ?? "", /no\.such\.service has not been/);
  } finally {
    await w.end();
  }
});

test("one signed request has one code, and nobody else can take it for theirs", { skip }, async () => {
  const w = await world();
  try {
    const sent = body(request());
    const first = await w.ask("POST", "/connect/requests", sent);
    assert.equal((await w.ask("POST", "/connect/requests", sent)).data["code"], first.data["code"], "an answer that was lost");
    // Whoever has read the request by its code cannot leave it again with a read key of their own.
    assert.equal((await w.ask("POST", "/connect/requests", { ...sent, readKeyHash: sha("mine") })).code, "CONNECT_REQUEST_REPLAYED");
  } finally {
    await w.end();
  }
});

test("who opened a request, and the consent to them, need its read key", { skip }, async () => {
  const w = await world();
  try {
    const path = `/connect/requests/${await w.create()}`;
    await w.ask("POST", `${path}/people`, { did: "1" });
    assert.equal((await w.ask("GET", path, undefined, { readKey: WRONG_KEY })).code, "READ_KEY_INVALID");
    assert.equal((await w.ask("GET", path, undefined, { readKey: "short" })).code, "READ_KEY_INVALID", "a header that is no key is not taken for none");
    const consent = { did: "1", signature: consentFor("1") };
    assert.equal((await w.ask("POST", `${path}/consents`, consent)).code, "READ_KEY_INVALID");
    assert.equal((await w.ask("POST", `${path}/consents`, consent, { readKey: WRONG_KEY })).code, "READ_KEY_INVALID");
    // A consent of another key, or for another person, is none.
    assert.equal((await w.ask("POST", `${path}/consents`, { did: "1", signature: consentFor("1", OPERATOR) }, { readKey: READ_KEY })).code, "SIGNATURE_INVALID");
    assert.equal((await w.ask("POST", `${path}/consents`, { did: "1", signature: consentFor("2") }, { readKey: READ_KEY })).code, "SIGNATURE_INVALID");
    assert.equal((await w.ask("POST", `${path}/consents`, { did: "2", signature: consentFor("2") }, { readKey: READ_KEY })).code, "PERSON_NOT_FOUND");
    assert.equal((await w.ask("GET", `${path}/people/2`)).code, "PERSON_NOT_FOUND");
    assert.equal((await w.ask("POST", `${path}/consents`, consent, { readKey: READ_KEY })).status, 200);
  } finally {
    await w.end();
  }
});

test("a request takes a few people and no more, however many ask at once", { skip }, async () => {
  const w = await world();
  try {
    const path = `/connect/requests/${await w.create()}`;
    const answers = await Promise.all(Array.from({ length: 12 }, (_, i) => w.ask("POST", `${path}/people`, { did: `person ${i}` })));
    assert.equal(answers.filter((answer) => answer.status === 200).length, MAX_PEOPLE);
    assert.deepEqual([...new Set(answers.filter((answer) => answer.status !== 200).map((answer) => answer.code))], ["TOO_MANY_PEOPLE"]);
    // The ones that are in stay in.
    const did = (answers.find((answer) => answer.status === 200) as Answer).data["did"];
    assert.equal((await w.ask("POST", `${path}/people`, { did })).status, 200);
  } finally {
    await w.end();
  }
});

test("a request that was declined or ran out takes nothing more, says so, and is then forgotten", { skip }, async () => {
  const w = await world();
  try {
    const declined = `/connect/requests/${await w.create()}`;
    assert.equal((await w.ask("POST", `${declined}/decline`)).data["status"], "declined");
    assert.equal((await w.ask("GET", declined, undefined, { readKey: READ_KEY })).data["status"], "declined");
    assert.equal((await w.ask("POST", `${declined}/people`, { did: "1" })).code, "CONNECT_REQUEST_DECLINED");
    assert.equal((await w.ask("POST", `${declined}/decline`)).code, "CONNECT_REQUEST_DECLINED");

    const left = `/connect/requests/${await w.create()}`;
    await w.ask("POST", `${left}/people`, { did: "1" });
    w.clock.at = T0 + 900;
    assert.equal((await w.ask("GET", left)).data["status"], "expired");
    for (const [method, path, sent, key] of [
      ["POST", `${left}/people`, { did: "2" }, undefined],
      ["GET", `${left}/people/1`, undefined, undefined],
      ["POST", `${left}/consents`, { did: "1", signature: consentFor("1") }, READ_KEY],
      ["POST", `${left}/decline`, undefined, undefined],
    ] as const)
      assert.equal((await w.ask(method, path, sent, key === undefined ? {} : { readKey: key })).code, "CONNECT_REQUEST_EXPIRED", path);

    await forgetRequests(w.sql, T0 + 900 + 3_599);
    assert.equal((await w.ask("GET", left)).data["status"], "expired", "for an hour it says that it ran out");
    await forgetRequests(w.sql, T0 + 900 + 3_601);
    assert.equal((await w.ask("GET", left)).code, "CONNECT_REQUEST_NOT_FOUND", "and goes with nobody making another");
    w.clock.at = T0 + 900 + 3_601;
    await w.create(request({ issuedAt: w.clock.at, expiresAt: w.clock.at + 900 }));
    assert.equal((await w.ask("GET", left)).code, "CONNECT_REQUEST_NOT_FOUND");
    assert.deepEqual({ ...(await w.sql`SELECT (SELECT count(*)::int FROM indexer.connect_request) AS requests, (SELECT count(*)::int FROM indexer.connect_person) AS people`)[0] }, { requests: 1, people: 0 });
  } finally {
    await w.end();
  }
});

test("guessing is dear, and a busy website's customers do not use up its server's minute", { skip }, async () => {
  const w = await world({ perMinute: 60 });
  try {
    // Ten wrong ones a minute, of whatever kind, and then nothing is looked up for that address.
    const until = async (attempt: () => Promise<Answer>): Promise<number> => {
      for (let tried = 0; tried < 100; tried += 1) if ((await attempt()).status === 429) return tried;
      return 100;
    };
    const wrong = "/connect/requests/00000000";
    assert.equal(await until(() => w.ask("GET", wrong, undefined, { ip: "198.51.100.1" })), 10);
    assert.equal(await until(() => w.ask("GET", wrong, undefined, { ip: "198.51.100.2", readKey: WRONG_KEY })), 10);
    assert.equal(await until(() => w.ask("POST", "/connect/requests", { ...body(request()), signature: "11".repeat(64) }, { ip: "198.51.100.5" })), 10);
    // A key made for the occasion that claims to be a service's.
    assert.equal(await until(() => w.ask("POST", "/connect/requests", body(request({ signer: keyFrom(9).address }), keyFrom(9)), { ip: "198.51.100.6" })), 10);
    // And no wrong one keeps the right read key from its answer, or a website from leaving its request.
    const busy = { ip: "198.51.100.8" };
    const mine = `/connect/requests/${await w.create()}`;
    assert.equal(await until(() => w.ask("GET", wrong, undefined, busy)), 10);
    assert.equal((await w.ask("GET", mine, undefined, { ...busy, readKey: READ_KEY })).status, 200);
    for (const readKey of [WRONG_KEY, "short", undefined]) assert.equal((await w.ask("GET", mine, undefined, { ...busy, ...(readKey === undefined ? {} : { readKey }) })).code, "RATE_LIMITED");
    assert.equal((await w.ask("GET", wrong, undefined, { ...busy, readKey: READ_KEY })).code, "RATE_LIMITED", "and that a code is none is not said either");
    assert.equal((await w.ask("POST", "/connect/requests", body(request()), busy)).status, 201);

    // Whoever saw a website's request cannot use up the website's allowance by sending it again, nor do it for nothing.
    const seen = body(request());
    assert.equal((await w.ask("POST", "/connect/requests", seen)).status, 201);
    assert.equal(await until(() => w.ask("POST", "/connect/requests", { ...seen, readKeyHash: sha("mine") }, { ip: "198.51.100.7" })), 10);

    assert.equal(await until(() => w.ask("POST", "/connect/requests", seen, { ip: "198.51.100.9" })), 60);

    // Sixty requests a minute, with the three above, for one operator, whatever addresses its servers have.
    const codes: string[] = [];
    for (let i = 0; i < 57; i += 1) codes.push(await w.create());
    assert.equal((await w.ask("POST", "/connect/requests", body(request()), { ip: "198.51.100.3" })).code, "RATE_LIMITED");
    // Each of them is polled on its own allowance, all from one address.
    for (let round = 0; round < 3; round += 1) for (const code of codes) assert.equal((await w.ask("GET", `/connect/requests/${code}`, undefined, { readKey: READ_KEY })).status, 200);
    assert.equal((await w.ask("GET", `/connect/requests/${codes[0] as string}`)).status, 200, "the address itself used nothing");

    // An agent's key costs nothing to make, so agents count by address.
    let seed = 20;
    assert.equal(await until(() => w.ask("POST", "/connect/requests", body(agentRequest((seed += 1)), keyFrom(seed)), { ip: "198.51.100.4" })), 6);
  } finally {
    await w.end();
  }
});

test("Tab's page may call it from a browser", { skip }, async () => {
  const w = await world();
  try {
    const path = `/v1/connect/requests/${await w.create()}/people`;
    const preflight = await w.app.request(path, { method: "OPTIONS", headers: { origin: "https://app.example", "access-control-request-method": "POST", "access-control-request-headers": "content-type" } });
    assert.deepEqual([preflight.status, preflight.headers.get("access-control-allow-origin"), preflight.headers.get("access-control-allow-headers")], [204, "*", "*"]);
    assert.match(preflight.headers.get("access-control-allow-methods") ?? "", /POST/);
    assert.equal((await w.ask("POST", path.slice(3), { did: "1" })).headers.get("access-control-allow-origin"), "*");
    assert.equal((await w.ask("POST", path.slice(3), { did: "" })).headers.get("access-control-allow-origin"), "*", "and reads why it was refused");
    // The rest of /v1 still takes no writes from a page.
    const elsewhere = await w.app.request("/v1/services", { method: "OPTIONS" });
    assert.doesNotMatch(elsewhere.headers.get("access-control-allow-methods") ?? "", /POST/);
  } finally {
    await w.end();
  }
});
