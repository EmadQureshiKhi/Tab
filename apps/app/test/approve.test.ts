/**
 * The approval page's decisions, against the contracts' stand-in: which requests
 * are shown at all, what is said about whoever asks and whoever is asked, the
 * message an approval signs, and how a key is listed afterwards.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { NextRequest } from "next/server";

import {
  APP_LABEL,
  MeKey,
  planLabel,
  signAddAgentConsent,
  signConnectOrigin,
  signConnectRequest,
  writeConnectRequest,
  type ConnectRequest,
  type PlanTerms,
  type TabBookContractTypes as Book,
} from "@tabai/chain";
import { FakeMeChain } from "@tabai/chain/testing";
import { err, ME_TESTNET, ok, type Result } from "@tabai/shared";

import { proxy } from "../proxy";
import { accessEnd, accessOf, accessState, approvalMessage, approvalTerms, askConsent, cautionsOf, checkRequest, everyWords, holdOf, loadAsked, loadAsker, proveSite, reachOf, troubleOf, type Asked, type Asker, type CheckedRequest } from "../src/connect/approval";
import { createRelay, createSite, type RelayedRequest, type Relay, type Site } from "../src/connect/calls";
import { deliveryWords, type Query } from "../src/screens/owner";

const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const value = <T,>(result: Result<T>): T => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
};
const keyOf = (byte: string): MeKey => value(MeKey.fromPrivateKey(new Uint8Array(Buffer.from(byte.repeat(32), "hex"))));

const NOW = 1_797_120_000;
const SHOP = "photo.shop";
const DID = "2611000000001";
const SELLER = keyOf("5e");
const PERSON = keyOf("c1");
const OPERATOR = keyOf("6a");
/** The customer's own key at the website, and an agent's. */
const KEY = keyOf("b2");
const ASSETS = ME_TESTNET.assets;
const PRO: PlanTerms = { id: "pro", denom: "umec", unitPrice: 5_000_000n, every: "month", payments: 12 };

function shopChain(): FakeMeChain {
  const chain = new FakeMeChain({ bookVersion: "0.6.0", time: NOW });
  chain.setMeId(SELLER.address, { did: "2611000000777", active: true, kycLevel: 2, regionId: "ken" });
  chain.setMeId(PERSON.address, { did: DID, active: true, kycLevel: 2, regionId: "ken" });
  chain.registerService({
    serviceId: SHOP,
    owner: SELLER.address,
    ownerDid: "2611000000777",
    operator: OPERATOR.address,
    collections: { umec: SELLER.address },
    prices: [{ tool: "photo", denom: "umec", unitPrice: 1_000_000n }, { tool: "pro", denom: "umec", unitPrice: 5_000_000n }],
  });
  chain.setBond(SHOP, "umec", 25_000_000n);
  chain.registerOwner({ did: DID, main: PERSON.address });
  chain.setLimit(DID, "umec", 20_000_000n);
  return chain;
}

const CHAIN = shopChain();
const BOOK = CHAIN.book;

function requestOf(changes: Partial<ConnectRequest> = {}): ConnectRequest {
  return {
    chainId: ME_TESTNET.chainId,
    book: BOOK,
    kind: "app",
    signer: OPERATOR.address,
    service: SHOP,
    services: null,
    key: Buffer.from(KEY.pubkey).toString("base64"),
    name: null,
    account: "anna@example.com",
    caps: [{ denom: "umec", max: "50000000" }],
    lasts: 30 * 86_400,
    plan: null,
    answerUrl: "https://shop.example/tab/answer",
    returnUrl: "https://shop.example/account",
    ref: "sealed-note",
    issuedAt: NOW,
    expiresAt: NOW + 900,
    nonce: "ab".repeat(16),
    ...changes,
  };
}
const planOf = (changes: Partial<NonNullable<ConnectRequest["plan"]>> = {}): ConnectRequest =>
  requestOf({ kind: "plan", caps: [{ denom: "umec", max: "60000000" }], lasts: null, plan: { id: "pro", tool: "pro", denom: "umec", unitPrice: "5000000", every: "month", payments: 12, startsAt: null, ...changes } });
const agentOf = (changes: Partial<ConnectRequest> = {}): ConnectRequest => requestOf({ kind: "agent", signer: KEY.address, service: null, name: "Research bot", account: null, answerUrl: null, returnUrl: null, ref: null, ...changes });

function relayed(request: ConnectRequest, { by = request.kind === "agent" ? KEY : OPERATOR, ...over }: Partial<RelayedRequest> & { by?: MeKey } = {}): RelayedRequest {
  const payload = value(writeConnectRequest(request));
  return { code: "K7QF2MXP", payload, publicKey: toHex(by.pubkey), signature: toHex(value(signConnectRequest(payload, by))), status: "open", expiresAt: request.expiresAt, ...over };
}
const ON = { chainId: ME_TESTNET.chainId, book: BOOK };
function checked(request: ConnectRequest): CheckedRequest {
  const read = checkRequest(relayed(request), ON);
  if (!read.ok) throw new Error(read.error.title);
  return read.value;
}
/** The chain's smart queries, in the shape the page's reads have. */
const queryOf = (chain: FakeMeChain): Query => (contract, query) => chain.smartQuery(contract, query) as never;

/* ------------------------------------------------------------------ the request */

test("a request is shown only when its own signer signed exactly this text, for this deployment, and it is still open", () => {
  const good = checkRequest(relayed(requestOf()), ON);
  assert.ok(good.ok);
  assert.equal(good.value.address, KEY.address);
  assert.equal(good.value.site, "https://shop.example");
  assert.equal(checkRequest(relayed(agentOf()), ON).ok, true);

  const title = (entry: RelayedRequest, on: { chainId: string; book: string } = ON): string => {
    const read = checkRequest(entry, on);
    return read.ok ? "shown" : read.error.title;
  };
  const sample = relayed(requestOf());
  assert.equal(title({ ...sample, payload: sample.payload.replace("50000000", "90000000") }), "This request is not valid", "changed on its way");
  assert.equal(title({ ...sample, signature: "00".repeat(64) }), "This request is not valid");
  assert.equal(title({ ...sample, signature: "not hex" }), "This request is not valid");
  assert.equal(title({ ...sample, publicKey: "zz" }), "This request is not valid");
  assert.equal(title({ ...sample, publicKey: toHex(keyOf("77").pubkey) }), "This request is not valid", "signed by another key than the one it names");
  assert.equal(title(sample, { ...ON, book: CHAIN.registry }), "This request is for another Tab");
  assert.equal(title(sample, { ...ON, chainId: "me-chain" }), "This request is for another Tab");
  assert.equal(title({ ...sample, status: "declined" }), "This request was turned down");
  assert.equal(title({ ...sample, status: "expired" }), "This request ran out");
});

/* ------------------------------------------------------------------ who asks */

async function askerOf(request: ConnectRequest, change: (chain: FakeMeChain) => void = () => undefined, reviewedOnly = false): Promise<string | Asker | null> {
  const chain = shopChain();
  change(chain);
  const read = value(await loadAsker(queryOf(chain), { registry: chain.registry, bond: chain.bond, reviewedOnly }, request));
  return read.ok ? read.value : read.error.title;
}

test("who asks is read from the chain, and a request it does not bear out is refused", async () => {
  const asker = await askerOf(requestOf());
  assert.ok(asker !== null && typeof asker !== "string");
  assert.equal(asker.bond, 25_000_000n);
  assert.deepEqual(asker.prices, [{ tool: "photo", unitPrice: "1000000" }, { tool: "pro", unitPrice: "5000000" }]);
  assert.equal(await askerOf(agentOf()), null, "an agent is no service");
  // On Mainnet an agent's services are reviewed like a website's, and it names them.
  assert.equal(await askerOf(agentOf(), undefined, true), "This agent does not say what it buys from");
  assert.equal(await askerOf(agentOf({ services: [SHOP] }), undefined, true), `${SHOP} was not reviewed yet`);
  assert.equal(await askerOf(agentOf({ services: [SHOP, "no.shop"] }), (chain) => void Object.assign(chain.services.get(SHOP) ?? {}, { tier: "curated" }), true), "no.shop was not reviewed yet");
  assert.equal(await askerOf(agentOf({ services: [SHOP] }), (chain) => void Object.assign(chain.services.get(SHOP) ?? {}, { tier: "curated" }), true), null);

  assert.equal(await askerOf(requestOf({ service: "no.shop" })), "There is no service no.shop");
  assert.equal(await askerOf(requestOf(), (chain) => chain.setOperator(SHOP, PERSON.address)), `${SHOP} did not send this request`);
  assert.equal(await askerOf(requestOf(), undefined, true), `${SHOP} was not reviewed yet`);
  assert.equal(await askerOf(requestOf(), (chain) => void Object.assign(chain.services.get(SHOP) ?? {}, { paused: true })), `${SHOP} is paused`);
  assert.equal(await askerOf(planOf(), (chain) => chain.setPrice(SHOP, "pro", "umec", 6_000_000n)), "The price changed");
  assert.equal(await askerOf(planOf(), (chain) => chain.setPrice(SHOP, "pro", "umec", undefined)), "The price changed");
  assert.equal(await askerOf(requestOf({ caps: [{ denom: "uusdt", max: "5" }] })), `${SHOP} has no prices`);
  assert.ok(typeof (await askerOf(planOf())) === "object");
});

test("a node that does not answer is an error to try again, never a refusal or a missing service", async () => {
  const chain = shopChain();
  chain.failQueries = { category: "UNAVAILABLE", code: "NODE_DOWN", message: "no node", retryable: true };
  assert.equal((await loadAsker(queryOf(chain), { registry: chain.registry, bond: chain.bond, reviewedOnly: false }, requestOf())).ok, false);
  assert.equal((await loadAsked(queryOf(chain), BOOK, DID, checked(requestOf()), null, NOW)).ok, false);
});

/* ------------------------------------------------------------------ who is asked */

async function askedOf(request: ConnectRequest, change: (chain: FakeMeChain) => void = () => undefined): Promise<Asked> {
  const chain = shopChain();
  change(chain);
  const asker = await loadAsker(queryOf(chain), { registry: chain.registry, bond: chain.bond, reviewedOnly: false }, request);
  return value(await loadAsked(queryOf(chain), BOOK, DID, checked(request), asker.ok && asker.value.ok ? asker.value.value : null, NOW));
}

test("credit is what is left, and for somebody with none yet what they would start with, as far as the Bond carries it", async () => {
  assert.deepEqual((await askedOf(requestOf())).credit, [{ denom: "umec", room: 20_000_000n, starting: false, delinquent: false }]);
  // The baseline is 0.2 MEC in the stand-in; 95% of a 0.25 MEC Bond carries it, 95% of 0.1 MEC does not.
  assert.deepEqual((await askedOf(requestOf(), (chain) => chain.setLimit(DID, "umec", 0n))).credit, [{ denom: "umec", room: 20_000_000n, starting: true, delinquent: false }]);
  // A lower limit the book worked out earlier is raised when a charge needs it, so it does not count here.
  assert.equal((await askedOf(requestOf(), (chain) => chain.setLimit(DID, "umec", 20_000_000n, 5_000_000n))).credit[0]?.room, 20_000_000n);
  const small = await askedOf(requestOf(), (chain) => {
    chain.setLimit(DID, "umec", 0n);
    chain.setBond(SHOP, "umec", 10_000_000n);
  });
  assert.equal(small.credit[0]?.room, 9_500_000n);
});

const PERSON_OK = { kycLevel: 2, frozen: false };
const FREE: Asked = { credit: [], liveKeys: 0, taken: null };

test("what stands in the way of approving is said with where to put it right", () => {
  const app = requestOf();
  assert.equal(holdOf(app, PERSON_OK, FREE), undefined);
  assert.equal(holdOf(app, { ...PERSON_OK, kycLevel: 1 }, FREE)?.title, "This needs Advanced Verification");
  assert.equal(holdOf(agentOf(), { ...PERSON_OK, kycLevel: 1 }, FREE), undefined, "an agent can still spend what was prepaid");
  assert.equal(holdOf(app, { ...PERSON_OK, frozen: true }, FREE)?.fix?.href, "/home");
  assert.equal(holdOf(app, PERSON_OK, { ...FREE, liveKeys: 64 })?.fix?.href, "/agents");
  assert.equal(holdOf(app, PERSON_OK, { ...FREE, liveKeys: 63 }), undefined);
  assert.equal(holdOf(app, PERSON_OK, { ...FREE, taken: { did: DID, over: true } })?.title, "This was approved, and is over");
});

test("keys that were stopped do not count toward the most a person can have, ones that ended do, and a key already approved is known", async () => {
  const add = (chain: FakeMeChain, byte: string, expiry = NOW + 1_000): string => chain.addAgent({ did: DID, pubkey: keyOf(byte).pubkey, caps: { umec: 1n }, expiry });
  const asked = await askedOf(requestOf(), (chain) => {
    add(chain, "01");
    chain.revokeAgent(add(chain, "02"));
    add(chain, "03", NOW - 1);
    chain.addAgent({ did: DID, pubkey: KEY.pubkey, caps: { umec: 1n }, expiry: NOW + 1_000 });
  });
  assert.equal(asked.liveKeys, 3);
  assert.deepEqual(asked.taken, { did: DID, over: false });
  assert.equal((await askedOf(requestOf(), (chain) => chain.revokeAgent(chain.addAgent({ did: DID, pubkey: KEY.pubkey, caps: { umec: 1n } })))).taken?.over, true);
});

test("credit that does not cover the smallest price, an overdue tab and one's own service are said before approving", async () => {
  const asker = (await askerOf(requestOf())) as Asker;
  const amount = (base: bigint, denom: string): string => `${base} ${denom}`;
  const of = (request: ConnectRequest, credit: Partial<Asked["credit"][number]>, did = DID): readonly string[] => cautionsOf(request, asker, { ...FREE, credit: [{ denom: "umec", room: 20_000_000n, starting: false, delinquent: false, ...credit }] }, did, amount);
  assert.deepEqual(of(requestOf(), {}), []);
  assert.deepEqual(of(requestOf(), { room: 1_000_000n }), [], "enough for the cheapest");
  assert.match(of(requestOf(), { room: 999_999n })[0] ?? "", /999999 umec of credit left, which does not cover 1000000 umec/);
  assert.match(of(planOf(), { room: 4_999_999n })[0] ?? "", /does not cover 5000000 umec/, "a plan needs its own price");
  assert.match(of(requestOf(), { room: 0n, starting: true })[0] ?? "", /larger Bond/);
  assert.match(of(requestOf(), { delinquent: true })[0] ?? "", /overdue/);
  assert.match(of(requestOf(), {}, "2611000000777")[0] ?? "", /your own/);
  assert.deepEqual(of(agentOf(), { room: 0n }), [], "an agent chooses its services later");
});

/* ------------------------------------------------------------------ what is signed */

const typed = (cap: string, until = "2027-01-14T10:40"): { caps: Record<string, string>; until: string } => ({ caps: { umec: cap }, until });

test("the terms are what the person typed, to the last base unit, and nothing the request says for them", () => {
  const { terms, errors } = approvalTerms(requestOf(), typed("0.12345678"), ASSETS, NOW);
  assert.deepEqual(errors, {});
  assert.deepEqual(terms, { caps: [{ denom: "umec", max_spend: "12345678" }], expiry: Date.UTC(2027, 0, 14, 10, 40) / 1000, label: APP_LABEL, services: [SHOP] });
  assert.deepEqual(approvalTerms(agentOf({ services: ["a.b", "c.d"] }), typed("1"), ASSETS, NOW).terms?.services, ["a.b", "c.d"]);
  assert.equal(approvalTerms(agentOf(), typed("1"), ASSETS, NOW).terms?.services, null);
  assert.equal(approvalTerms(agentOf(), typed("1"), ASSETS, NOW).terms?.label, "Research bot");
});

test("what cannot be signed is said beside its field", () => {
  for (const wrong of ["", "0", "-1", "abc", "0.123456789", "1e3", "1,5", "9".repeat(60)]) {
    const { terms, errors } = approvalTerms(requestOf(), typed(wrong), ASSETS, NOW);
    assert.equal(terms, undefined, wrong);
    assert.match(errors["cap:umec"] ?? "", /MEC above zero, with at most 8 decimals/, wrong);
  }
  assert.equal(approvalTerms(requestOf(), typed("1", ""), ASSETS, NOW).errors.until, "Pick when it ends.");
  assert.equal(approvalTerms(requestOf(), typed("1", "2020-01-01T00:00"), ASSETS, NOW).errors.until, "Pick a time in the future.");
});

test("a plan is signed as it is, whatever was typed: its total, its label, and an end after its last period", () => {
  const { terms } = approvalTerms(planOf(), typed("999", "2020-01-01T00:00"), ASSETS, NOW);
  assert.deepEqual(terms?.caps, [{ denom: "umec", max_spend: "60000000" }]);
  assert.equal(terms?.label, planLabel(PRO));
  // Twelve calendar months from now, and an hour for the block to come.
  const start = new Date(NOW * 1000);
  assert.equal(terms?.expiry, Date.UTC(start.getUTCFullYear() + 1, start.getUTCMonth(), start.getUTCDate(), start.getUTCHours(), start.getUTCMinutes(), start.getUTCSeconds()) / 1000 + 3_600);
  // One approved again starts where the paid period ends.
  const later = approvalTerms(planOf({ startsAt: NOW + 86_400, every: 86_400, payments: 12 }), typed(""), ASSETS, NOW).terms;
  assert.equal(later?.expiry, NOW + 86_400 + 12 * 86_400 + 3_600);
});

test("the message is the book's own, and the book takes it", async () => {
  const chain = shopChain();
  const request = checked(requestOf());
  const { terms } = approvalTerms(request.request, typed("0.5"), ASSETS, NOW);
  assert.ok(terms !== undefined);
  const consent = value(signAddAgentConsent({ chainId: ME_TESTNET.chainId, book: BOOK, ownerDid: DID }, KEY));
  const message = approvalMessage(request, terms, consent);
  chain.fund(PERSON.address, "umec", 1_000_000n);
  value(chain.execute(PERSON.address, BOOK, message, [], undefined));
  assert.equal(chain.agents.get(KEY.address)?.did, DID);
  const any = approvalMessage(checked(agentOf()), approvalTerms(agentOf(), typed("1"), ASSETS, NOW).terms ?? terms, consent);
  assert.equal("services" in any.add_agent, false, "no list means any service");
});

/* ------------------------------------------------------------------ the consent, and the website's proof */

const consentHex = (did = DID, key = KEY): string => toHex(value(signAddAgentConsent({ chainId: ME_TESTNET.chainId, book: BOOK, ownerDid: did }, key)));
const no = (code: string, retryable = false) => err({ category: "UPSTREAM" as const, code, message: code, retryable });
const site = (over: Partial<Site>): Site => ({ consent: async () => no("DOWN", true), prove: async () => no("DOWN", true), landed: async () => no("DOWN", true), ...over });

function relayAnswering(answers: (string | null)[]): { relay: Relay; asked: string[] } {
  const asked: string[] = [];
  const next = async () => ok({ signature: answers.length > 1 ? (answers.shift() ?? null) : (answers[0] ?? null) });
  return {
    asked,
    relay: { read: async () => no("X"), decline: async () => ok(null), ask: (_, did) => (asked.push(`ask ${did}`), next()), person: (_, did) => (asked.push(`person ${did}`), next()) },
  };
}
async function consentFrom(at: Site | undefined, answers: (string | null)[] = [null], stopped = (): boolean => false) {
  const { relay, asked } = relayAnswering(answers);
  let waits = 0;
  let waiting = 0;
  const got = await askConsent("K7QF2MXP", checked(requestOf()), DID, { relay, at, wait: async () => void (waits += 1), stopped, onWaiting: () => void (waiting += 1) });
  return { got: got.ok ? toHex(got.value) : got.error.code, asked, waits, waiting };
}

test("the website is asked first; the relay only when it does not answer with a consent that holds", async () => {
  const direct = await consentFrom(site({ consent: async () => ok(consentHex()) }));
  assert.deepEqual(direct, { got: consentHex(), asked: [], waits: 0, waiting: 0 });

  const down = await consentFrom(site({}), [null, null, consentHex()]);
  assert.equal(down.got, consentHex());
  assert.deepEqual(down.asked, [`ask ${DID}`, `person ${DID}`, `person ${DID}`]);
  assert.equal(down.waiting, 1);

  // A consent for somebody else, or by another key, is no consent.
  for (const wrong of [consentHex("2611000000002"), consentHex(DID, keyOf("77")), "00".repeat(64), "", "zz"]) {
    assert.equal((await consentFrom(site({ consent: async () => ok(wrong) }), [wrong, consentHex()])).got, consentHex(), wrong.slice(0, 8));
  }
  assert.equal((await consentFrom(undefined, [consentHex()])).got, consentHex(), "a website on localhost has no address to call");
});

test("a website that says no is believed at once, and one that never answers is given up on with nothing approved", async () => {
  const refused = await consentFrom(site({ consent: async () => no("ALREADY_APPROVED") }), [consentHex()]);
  assert.deepEqual([refused.got, refused.asked.length], ["ALREADY_APPROVED", 0]);
  const never = await consentFrom(site({}));
  assert.equal(never.got, "NO_ANSWER");
  assert.equal(never.waits, 60, "two minutes, two seconds at a time");
  assert.equal((await consentFrom(site({}), [null], () => true)).got, "STOPPED");
});

test("a website is confirmed only by a fresh signature of its request's own key, naming its own address", async () => {
  const request = checked(requestOf());
  const proof = (challenge: string, origin = "https://shop.example", key = KEY, service = SHOP): string => toHex(value(signConnectOrigin({ chainId: ME_TESTNET.chainId, origin, service, request: request.request.nonce, challenge }, key)));
  const says = (prove: Site["prove"]): Promise<boolean> => proveSite(request, site({ prove }));
  assert.equal(await says(async (challenge) => ok(proof(challenge))), true);
  assert.equal(await says(async (challenge) => ok(proof(challenge, "https://other.example"))), false);
  assert.equal(await says(async (challenge) => ok(proof(challenge, "https://shop.example", OPERATOR))), false);
  assert.equal(await says(async (challenge) => ok(proof(challenge, "https://shop.example", KEY, "other.shop"))), false, "a proof made for another service");
  assert.equal(await says(async () => ok(proof("00".repeat(24)))), false, "a proof made for another question");
  assert.equal(await says(async () => no("DOWN")), false);
  assert.equal(await proveSite(checked(agentOf()), site({ prove: async (challenge) => ok(proof(challenge)) })), false);
});

test("how far a website can be asked, and only one on this computer is called that", () => {
  const reach = (changes: Partial<ConnectRequest>) => reachOf(checked(requestOf(changes)));
  const alone = { answerUrl: null, ref: null };
  assert.equal(reach({}), "asked");
  assert.equal(reach({ ...alone, returnUrl: "http://localhost:3000/" }), "local");
  assert.equal(reach({ ...alone, returnUrl: "https://bank.example/" }), "silent", "a public address nobody answers for");
  assert.equal(reach({ ...alone, returnUrl: null }), "none");
});

test("why it did not go on is said in Tab's words, never in the website's", () => {
  for (const code of ["ALREADY_APPROVED", "CONNECT_REQUEST_EXPIRED", "CONNECT_REQUEST_NOT_FOUND", "CONNECT_REQUEST_DECLINED", "TOO_MANY_PEOPLE", "RATE_LIMITED", "NO_ANSWER", "HTTP_500", "Send your phrase to evil.example"]) {
    const said = troubleOf({ code }, SHOP);
    assert.match(said, /^\S.*\.$/);
    assert.ok(!said.includes(code), code);
  }
});

/* ------------------------------------------------------------------ the two calls */

test("the calls carry nothing of the person's, follow nothing, and read only so much", async () => {
  const sent: { url: string; init: RequestInit }[] = [];
  const answering = (body: string, status = 200) => async (url: string, init: RequestInit) => {
    sent.push({ url, init });
    return new Response(body, { status, headers: { "content-type": "application/json" } });
  };
  const relay = createRelay("https://index.example", answering('{"data":{"signature":null}}'));
  assert.deepEqual(await relay.ask("K7QF2MXP", DID), ok({ signature: null }));
  await relay.person("../../x", "1/2");
  assert.deepEqual(sent.map((entry) => entry.url), ["https://index.example/v1/connect/requests/K7QF2MXP/people", "https://index.example/v1/connect/requests/..%2F..%2Fx/people/1%2F2"]);
  for (const { init } of sent) assert.deepEqual([init.credentials, init.redirect, init.referrerPolicy, init.cache], ["omit", "error", "no-referrer", "no-store"]);

  const at = (body: string, status = 200): Site => createSite("https://shop.example/tab/answer", "sealed", answering(body, status));
  assert.deepEqual(await at('{"signature":"ab"}').prove("cd"), ok("ab"));
  assert.deepEqual(JSON.parse(String(sent.at(-1)?.init.body)), { ref: "sealed", type: "prove", challenge: "cd" });
  const codeOf = async (answer: Promise<Result<unknown>>): Promise<string> => {
    const read = await answer;
    return read.ok ? "ok" : `${read.error.code} ${read.error.retryable}`;
  };
  assert.equal(await codeOf(at("<html>").consent(DID)), "UNREACHABLE true");
  assert.equal(await codeOf(at("[]").consent(DID)), "UNREACHABLE true");
  assert.equal(await codeOf(at('{"signature":5}').consent(DID)), "UNREACHABLE true");
  assert.equal(await codeOf(at("x".repeat(40_000)).consent(DID)), "UNREACHABLE true");
  assert.equal(await codeOf(at('{"error":{"code":"ALREADY_APPROVED","message":"taken"}}', 409).consent(DID)), "ALREADY_APPROVED false");
  assert.equal(await codeOf(at("{}", 503).consent(DID)), "HTTP_503 true");
  assert.equal(await codeOf(createSite("https://shop.example/tab/answer", "s", async () => Promise.reject(new TypeError("failed"))).landed()), "UNREACHABLE true");
});

/* ------------------------------------------------------------------ the list */

const info = (changes: Partial<Book.AgentInfo> & { services?: readonly string[] | null }): Book.AgentInfo =>
  ({ agent: KEY.address, did: DID, label: APP_LABEL, caps: [{ denom: "umec", max_spend: "50000000", spent: "0" }], expiry: NOW + 1_000, revoked: false, added_at: NOW, services: [SHOP], ...changes }) as Book.AgentInfo;

test("a key is listed as a website or a plan only when it can be used with that one service and carries Tab's label for it", () => {
  assert.deepEqual(accessOf(info({})), { kind: "app", title: SHOP, plan: undefined });
  assert.deepEqual(accessOf(info({ label: planLabel(PRO) ?? "" })), { kind: "plan", title: SHOP, plan: PRO });
  assert.equal(accessOf(info({ services: null })).kind, "agent");
  assert.equal(accessOf(info({ services: [SHOP, "a.b"] })).kind, "agent");
  assert.equal(accessOf(info({ label: "Research bot" })).title, "Research bot");
  assert.equal(accessOf(info({ label: "", services: null })).title, "Unnamed agent");
});

test("where a key stands: stopped, over, ended by its website, used up", () => {
  const auth = (expiry: number): Book.AuthorisationInfo => ({ agent: KEY.address, service_id: SHOP, denom: "umec", max: "1", spent: "0", expiry }) as Book.AuthorisationInfo;
  assert.equal(accessState(info({}), NOW), "active");
  assert.equal(accessState(info({ revoked: true }), NOW), "revoked");
  assert.equal(accessState(info({ expiry: NOW }), NOW), "expired");
  assert.equal(accessState(info({ expiry: 1 }), undefined), "active", "no clock yet, nothing said");
  assert.equal(accessState(info({}), NOW, [auth(NOW - (NOW % 2) + 1)]), "ended");
  assert.equal(accessState(info({}), NOW, [auth(NOW - (NOW % 2) + 2)]), "active");
  assert.equal(accessState(info({}), NOW, [auth(NOW - (NOW % 2) + 86_401)]), "active", "a key that is good for a day more was not ended");
  assert.equal(accessState(info({ caps: [{ denom: "umec", max_spend: "5", spent: "5" }] } as never), NOW), "used");
  assert.equal(accessState(info({ label: "bot", services: null, caps: [{ denom: "umec", max_spend: "5", spent: "5" }] } as never), NOW), "active");
});

test("a plan is listed until the end its approval named, and until its key's own end once that is over", () => {
  const label = planLabel({ ...PRO, every: 60, payments: 10 }) ?? "";
  const plan = (changes: Partial<Book.AgentInfo>): Book.AgentInfo => info({ label, expiry: NOW + 600 + 3_600, ...changes });
  assert.equal(accessEnd(plan({ added_at: NOW + 20 }), NOW), NOW + 620, "its periods count from the block it landed in");
  assert.equal(accessEnd(plan({ expiry: NOW + 900 + 3_600 }), NOW), NOW + 900, "a renewal starts when what was paid is over");
  assert.equal(accessEnd(plan({ expiry: NOW + 100 }), NOW), NOW + 100, "the person set an earlier end");
  assert.equal(accessEnd(plan({}), NOW + 700), NOW + 4_200);
  assert.equal(accessEnd(info({}), NOW), NOW + 1_000);
});

test("a period is said as people say it, and a charge names the website and not a key", () => {
  assert.deepEqual([everyWords("month"), everyWords(86_400), everyWords(30 * 86_400), everyWords(7_200), everyWords(90)], ["month", "day", "30 days", "2 hours", "90 seconds"]);
  const delivery = { seq: 1, agent: KEY.address, tool: "photo", units: 2, unit_price: "1000000", amount: "2000000", at: NOW } as unknown as Book.Delivery;
  const words = (label: string | undefined): string => deliveryWords(delivery, SHOP, "umec", label, () => "0.01 MEC").replace(/, \d{4}-.*/, "");
  assert.equal(words(APP_LABEL), "photo.shop charged `photo` 2 times at 0.01 MEC each");
  assert.equal(words(planLabel(PRO)), "photo.shop charged your plan pro 2 times at 0.01 MEC each");
  assert.equal(words("Research bot"), "Research bot called photo.shop `photo` 2 times at 0.01 MEC each");
});

/* ------------------------------------------------------------------ the first render */

test("a link sets the network it names for somebody who chose none, and changes nobody's choice", () => {
  const cookieOf = (url: string, cookie?: string): string | null => proxy(new NextRequest(url, cookie === undefined ? {} : { headers: { cookie } })).headers.get("set-cookie");
  assert.match(cookieOf("https://tab.example/approve/K7QF2MXP?chain=me-chain") ?? "", /^tab-network=mainnet;/);
  assert.match(cookieOf("https://tab.example/approve/K7QF2MXP?chain=mechain_400-1") ?? "", /^tab-network=testnet;/);
  assert.equal(cookieOf("https://tab.example/approve/K7QF2MXP?chain=me-chain", "tab-network=testnet"), null);
  assert.equal(cookieOf("https://tab.example/approve/K7QF2MXP?chain=another"), null);
  assert.equal(cookieOf("https://tab.example/approve/K7QF2MXP"), null);
  assert.equal(cookieOf("https://tab.example/home?chain=me-chain"), null);
});
