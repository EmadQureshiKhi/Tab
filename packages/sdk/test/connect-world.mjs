/**
 * A website with Tab Connect, its customers and a relay, over the contracts'
 * stand-in, which moves on only when somebody waits or a test says so.
 *
 * The relay here is one map that checks what the real one checks. The customer
 * does what Tab's approval page does: reads the request, checks it, asks for the
 * key's consent and sends `add_agent`, with whatever they changed.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { fromHex, toBase64 } from "@cosmjs/encoding";
import { agentAddressFromPubkey, APP_LABEL, connectKeyBytes, MeKey, planEnd, planLabel, readConnectCode, verifyAddAgentConsent, verifyConnectRequest } from "@tabai/chain";
import { FakeMeChain } from "@tabai/chain/testing";

import { createTabConnect } from "../dist/connect/index.js";

export const SERVICE = "shop.example";
export const SITE = "https://shop.example";
export const PHOTO = 1_000_000n;
export const PRO = 5_000_000n;
export const DAY = 86_400;
export const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

export const value = (result) => {
  assert.ok(result.ok, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
  return result.value;
};
export const refusal = (result) => {
  assert.equal(result.ok, false, `expected a refusal, got ${JSON.stringify(result.value, (_, item) => (typeof item === "bigint" ? `${item}` : item))}`);
  return result.error;
};
export const keyOf = (byte) => value(MeKey.fromPrivateKey(fromHex(byte.repeat(32))));
const sha = (text) => createHash("sha256").update(text).digest("hex");

/** The relay's routes as `fetch` sees them. */
export function relayOf(chain) {
  const requests = new Map();
  const relay = { requests, down: false, calls: [] };
  relay.fetch = async (url, init = {}) => {
    const { pathname } = new URL(url);
    relay.calls.push(`${init.method ?? "GET"} ${pathname}`);
    if (relay.down) throw new TypeError("fetch failed");
    if (relay.full) return new Response(JSON.stringify({ error: { category: "LIMIT", code: "RATE_LIMITED", message: "120 points a minute" } }), { status: 429 });
    const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const no = (status, category, code) => answer(status, { error: { category, code, message: code } });
    const [, , , , code, what] = pathname.split("/");
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    if (code === undefined) {
      const read = verifyConnectRequest(body.payload, fromHex(body.publicKey), fromHex(body.signature));
      if (!read.ok) return no(400, "VALIDATION", read.error.code);
      const made = Array.from(sha(body.payload).slice(0, 8).toUpperCase(), (c) => c).join("");
      requests.set(made, { ...body, code: made, request: read.value, people: new Map(), opened: false, declined: false });
      return answer(201, { data: { code: made, expiresAt: read.value.expiresAt } });
    }
    const found = requests.get(code);
    if (found === undefined) return no(404, "NOT_FOUND", "CONNECT_REQUEST_NOT_FOUND");
    const bearer = new Headers(init.headers).get("authorization")?.slice("Bearer ".length);
    if (bearer !== undefined && sha(bearer) !== found.readKeyHash) return no(403, "AUTHORISATION", "READ_KEY_INVALID");
    const status = found.declined ? "declined" : found.request.expiresAt <= chain.time ? "expired" : "open";
    const person = (did) => ({ did, signature: found.people.get(did) ?? null });
    if (what === "consents") {
      if (bearer === undefined) return no(403, "AUTHORISATION", "READ_KEY_INVALID");
      found.people.set(body.did, body.signature);
      return answer(200, { data: person(body.did) });
    }
    if (bearer === undefined) found.opened = true;
    const { payload, publicKey, signature } = found;
    return answer(200, {
      data: { code, payload, publicKey, signature, status, opened: found.opened, expiresAt: found.request.expiresAt, people: bearer === undefined ? null : [...found.people.keys()].map(person) },
    });
  };
  return relay;
}

/** Somebody with an ME ID, registered at Tab, with credit. */
export function personOf(chain, byte, { did, kycLevel = 2, limit = 1_000n * PHOTO } = {}) {
  const key = keyOf(byte);
  const id = did ?? `10000000000${Number.parseInt(byte, 16).toString().padStart(3, "0")}`;
  chain.setMeId(key.address, { did: id, active: true, kycLevel, regionId: "me_earth" });
  chain.fund(key.address, "umec", 100_000_000n);
  chain.registerOwner({ did: id, main: key.address });
  chain.setLimit(id, "umec", limit);
  return { key, did: id, address: key.address, signer: chain.signer(key.address) };
}

export async function shop({ start = true, ...options } = {}) {
  const chain = new FakeMeChain({ bookVersion: "0.6.0" });
  const operator = keyOf("6a");
  const seller = keyOf("5e");
  chain.fund(operator.address, "umec", 1_000_000_000n);
  chain.setMeId(seller.address, { did: "2000000000001", active: true, kycLevel: 2, regionId: "me_earth" });
  chain.registerService({
    serviceId: SERVICE,
    owner: seller.address,
    ownerDid: "2000000000001",
    operator: operator.address,
    collections: { umec: seller.address },
    prices: [{ tool: "photo", denom: "umec", unitPrice: PHOTO }, { tool: "video", denom: "umec", unitPrice: 10n * PHOTO }, { tool: "pro", denom: "umec", unitPrice: PRO }],
  });
  const relay = relayOf(chain);
  const waits = [];
  const setUp = (more = {}) =>
    createTabConnect({
      serviceId: SERVICE,
      key: operator,
      network: "testnet",
      secret: "a secret of the tests, made of more than 32 bytes",
      contracts: { book: chain.book, registry: chain.registry },
      siteUrl: SITE,
      usage: { cap: "0.5", denom: "umec", lasts: "30d" },
      plans: { pro: { tool: "pro", denom: "umec", every: "day", payments: 5 } },
      chain,
      signing: chain.signer(operator.address),
      signingFor: (key, feeGranter) => chain.signer(key.address, { feeGranter }),
      fetchImpl: relay.fetch,
      logger: silent,
      now: () => chain.time * 1000,
      wait: async (ms) => {
        waits.push(ms);
        chain.advance(Math.ceil(ms / 1000));
      },
      ...options,
      ...more,
    });

  /** What Tab's page does with a code, up to the signature. `give` answers for the website's server. */
  const open = async (typed) => {
    const code = readConnectCode(typed);
    const { data } = await (await relay.fetch(`https://relay.example/v1/connect/requests/${code}`)).json();
    const request = value(verifyConnectRequest(data.payload, fromHex(data.publicKey), fromHex(data.signature)));
    return { code, request };
  };
  const ask = (code, did) => {
    const { people } = relay.requests.get(code);
    if (!people.has(did)) people.set(did, null);
  };
  const approve = async (person, typed, connect, { customer, ticket, cap, lasts, services, consent } = {}) => {
    const { code, request } = await open(typed);
    let signature = consent;
    if (signature === undefined && connect !== undefined) {
      if (ticket !== undefined) {
        ask(code, person.did);
        value(await connect.progress(customer, ticket));
        signature = relay.requests.get(code).people.get(person.did);
      } else signature = value(await connect.consent(request.ref, person.did)).signature;
    }
    const pubkey = connectKeyBytes(request.key);
    const agent = value(agentAddressFromPubkey(pubkey));
    assert.ok(verifyAddAgentConsent({ chainId: request.chainId, book: request.book, ownerDid: person.did }, pubkey, fromHex(signature)), "the consent is this key's, for this person");
    const start = Math.max(chain.time, request.plan?.startsAt ?? 0);
    const sent = await person.signer.executeContract(request.book, {
      add_agent: {
        agent,
        pubkey: request.key,
        caps: [{ denom: request.caps[0].denom, max_spend: (cap ?? request.caps[0].max).toString() }],
        expiry: request.plan === null ? chain.time + (lasts ?? request.lasts) : planEnd(start, request.plan) + 3_600,
        label: request.plan === null ? APP_LABEL : planLabel({ ...request.plan, unitPrice: BigInt(request.plan.unitPrice) }),
        signature: toBase64(fromHex(signature)),
        services: services ?? [request.service],
      },
    });
    return { sent, agent, request };
  };
  const connect = start ? value(await setUp()) : undefined;
  /** Asks, approves and finishes in one go. */
  const connected = async (person, customer, { plan, again, ...changes } = {}) => {
    const { code, ticket } = value(await connect.invite(customer, { plan, again }));
    const { sent, agent } = await approve(person, code, connect, changes);
    value(sent);
    const connection = value(await connect.connection(customer, { plan, wait: true }));
    return { code, ticket, agent, connection };
  };
  const delivered = (did, denom = "umec") => chain.tabs.get(`${did} ${SERVICE} ${denom}`)?.deliveries ?? [];
  return { chain, relay, operator, seller, setUp, connect, open, ask, approve, connected, delivered, waits };
}
