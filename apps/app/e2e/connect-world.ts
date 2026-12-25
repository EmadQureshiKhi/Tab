/**
 * A website with Tab Connect beside the fake testnet, for the browser tests of
 * the approval page.
 *
 * The website is the kit itself (`@trytabai/sdk/connect` and its handler), so
 * what the page meets is what a shop runs: it signs the request, answers the
 * page's questions, and finishes its side on chain. The chain under both is the
 * contracts' stand-in, which the fake wallet's signatures move. The relay is one
 * map with the real one's routes and answers.
 */

import { createHash, randomBytes } from "node:crypto";

import type { Page } from "@playwright/test";
import { CONNECT_CODE_LETTERS, CONNECT_CODE_LENGTH, MeKey, readConnectCode, signAddAgentConsent, signConnectRequest, verifyConnectRequest, writeConnectRequest, type ConnectRequest } from "@tabai/chain";
import { FakeMeChain } from "@tabai/chain/testing";
import type { Result } from "@tabai/shared";
import { connectHandler, createTabConnect, type TabConnect, type TabConnectOptions } from "@trytabai/sdk/connect";

import { BOND, BOOK, DID, installWorld, OWNER, REGISTRY, type WorldHandle, type WorldOptions } from "./world";

export const SHOP = "photo.shop";
export const SITE = "https://shop.example";
/** 0.01, 0.1 and 0.05 MEC. */
export const PHOTO = 1_000_000n;
const VIDEO = 10_000_000n;
export const PRO = 5_000_000n;
const REST = "https://beta-hub-1317.explorer-testnet.me";
const RELAY = "http://127.0.0.1:9";
const LEVELS = ["KYC_LEVEL_NONE", "KYC_LEVEL_ONE", "KYC_LEVEL_TWO"];

const fromHex = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "hex"));
const value = <T>(result: Result<T>): T => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
};
const keyOf = (byte: string): MeKey => value(MeKey.fromPrivateKey(fromHex(byte.repeat(32))));
const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const seconds = (): number => Math.floor(Date.now() / 1000);

interface Relayed {
  readonly payload: string;
  readonly publicKey: string;
  readonly signature: string;
  readonly request: ConnectRequest;
  readonly readKeyHash: string;
  readonly people: Map<string, string | null>;
  /** Whether anybody but its maker has read it. */
  opened: boolean;
  declined: boolean;
}

export interface Shop {
  readonly chain: FakeMeChain;
  readonly connect: TabConnect;
  readonly world: WorldHandle;
  /** Every request the relay holds, by code. */
  readonly relayed: Map<string, Relayed>;
  /** What Tab's page asked the website's server, in order. */
  readonly asked: { type: string; [field: string]: unknown }[];
  /** Leaves a request of a customer, and returns its code, the address of its page, and what the customer asks after it with. */
  invite(customer: string, options?: { plan?: string; account?: string; again?: boolean }): Promise<{ code: string; url: string; ticket: string }>;
  /** Leaves an agent's request, as its terminal does, and answers whoever asks. */
  agent(name: string, options?: Partial<ConnectRequest>): { code: string; address: string };
  /** Leaves any request, signed by `key`. */
  leave(payload: string, key: MeKey): string;
  /** Serves the website to another tab; `html` is its page. */
  serve(page: Page, html?: string): Promise<void>;
  /** Who is signed in at the website: an id, or nobody. */
  session: { customer: string | null };
  /** Changes what the website answers its own page, given the address and the answer. */
  serving: { change?: (path: string, body: unknown) => unknown };
}

export interface ShopOptions extends Omit<WorldOptions, "onSigned"> {
  /** Where the website is; on localhost Tab's page cannot call it. */
  readonly siteUrl?: string;
  readonly connect?: Partial<TabConnectOptions>;
  readonly kycLevel?: 1 | 2;
  /** The person has an owner record (the default). */
  readonly registered?: boolean;
  /** The website's server does not answer Tab's page. */
  readonly siteDown?: boolean;
  /** What is changed on chain before the website starts. */
  readonly before?: (chain: FakeMeChain) => void;
}

export async function installShop(page: Page, baseURL: string, options: ShopOptions = {}): Promise<Shop> {
  const { siteUrl = SITE, kycLevel = 2, registered = true, siteDown = false } = options;
  const address = options.address ?? OWNER;
  const chain = new FakeMeChain({ bookVersion: "0.6.0", time: seconds(), contracts: { book: BOOK, registry: REGISTRY, bond: BOND } });
  const operator = keyOf("6a");
  const seller = keyOf("5e");
  chain.fund(operator.address, "umec", 1_000_000_000n);
  chain.setMeId(seller.address, { did: "2612129581777", active: true, kycLevel: 2, regionId: "ken" });
  chain.registerService({
    serviceId: SHOP,
    owner: seller.address,
    ownerDid: "2612129581777",
    operator: operator.address,
    collections: { umec: seller.address },
    prices: [{ tool: "photo", denom: "umec", unitPrice: PHOTO }, { tool: "video", denom: "umec", unitPrice: VIDEO }, { tool: "pro", denom: "umec", unitPrice: PRO }],
  });
  chain.setBond(SHOP, "umec", 25_000_000n);
  chain.setMeId(address, { did: DID, active: true, kycLevel, regionId: "ken" });
  chain.fund(address, "umec", 100_000_000n);
  if (registered) chain.registerOwner({ did: DID, main: address });
  chain.setLimit(DID, "umec", 20_000_000n);
  options.before?.(chain);

  const world = await installWorld(page, {
    ...options,
    onSigned: (contract, msg, funds) => {
      chain.time = seconds();
      value(chain.execute(address, contract, msg, funds, undefined));
    },
  });

  /* ---- the relay */
  const relayed: Shop["relayed"] = new Map();
  const put = (body: { payload: string; publicKey: string; signature: string; readKeyHash: string }): string => {
    const request = value(verifyConnectRequest(body.payload, fromHex(body.publicKey), fromHex(body.signature)));
    const code = [...randomBytes(CONNECT_CODE_LENGTH)].map((byte) => CONNECT_CODE_LETTERS[byte % CONNECT_CODE_LETTERS.length]).join("");
    relayed.set(code, { ...body, request, people: new Map(), opened: false, declined: false });
    return code;
  };
  const relay = async (url: string, method: string, body: string | null, bearer?: string): Promise<{ status: number; body: unknown }> => {
    const no = (status: number, category: string, code: string, message: string) => ({ status, body: { error: { category, code, message } } });
    const [, , , , code, what, did] = new URL(url).pathname.split("/");
    const sent = body === null || body === "" ? {} : (JSON.parse(body) as Record<string, string>);
    if (code === undefined) {
      const made = put(sent as never);
      return { status: 201, body: { data: { code: made, expiresAt: relayed.get(made)?.request.expiresAt } } };
    }
    const found = relayed.get(code);
    if (found === undefined) return no(404, "NOT_FOUND", "CONNECT_REQUEST_NOT_FOUND", "no request has this code");
    // Whoever made the request, and nobody else, reads who opened it and leaves consents.
    if (bearer === undefined ? what === "consents" : createHash("sha256").update(bearer).digest("hex") !== found.readKeyHash) return no(403, "AUTHORISATION", "READ_KEY_INVALID", "this needs the request's own read key, as a bearer token");
    if (bearer === undefined) found.opened = true;
    const status = found.declined ? "declined" : found.request.expiresAt <= seconds() ? "expired" : "open";
    const person = (id: string) => ({ did: id, signature: found.people.get(id) ?? null });
    if (what !== undefined && status !== "open") return no(409, "CONFLICT", `CONNECT_REQUEST_${status.toUpperCase()}`, "this request ran out; ask for a new one");
    if (what === "people" && method === "POST") {
      const id = sent["did"] ?? "";
      if (!found.people.has(id)) found.people.set(id, null);
      return { status: 200, body: { data: person(id) } };
    }
    if (what === "people") return { status: 200, body: { data: person(did ?? "") } };
    if (what === "consents") {
      found.people.set(sent["did"] ?? "", sent["signature"] ?? null);
      return { status: 200, body: { data: person(sent["did"] ?? "") } };
    }
    if (what === "decline") found.declined = true;
    const { payload, publicKey, signature, request } = found;
    const view = { code, payload, publicKey, signature, status: found.declined ? "declined" : status, opened: found.opened, expiresAt: request.expiresAt, people: bearer !== undefined ? [...found.people.keys()].map(person) : null };
    return { status: 200, body: { data: view } };
  };
  await page.route(`${RELAY}/v1/connect/**`, async (route) => {
    const request = route.request();
    const answer = await relay(request.url(), request.method(), request.postData());
    await route.fulfill({ status: answer.status, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(answer.body) });
  });

  /* ---- the chain, behind the reads the page makes of these contracts */
  await page.route(
    (url) => url.href.startsWith(REST) && (url.pathname === "/metaearth/did/did" || /\/contract\/[^/]+\/smart\//.test(url.pathname)),
    async (route) => {
      const url = new URL(route.request().url());
      chain.time = seconds();
      const json = (status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
      if (url.pathname === "/metaearth/did/did") {
        const at = url.searchParams.get("address") ?? "";
        const id = chain.meIds.get(at);
        if (id === undefined || id === "fail") return json(500, { code: 2, message: "codespace did code 111: DID not found", details: [] });
        return json(200, { info: { did: id.did, address: at, pubkey: "", status: id.active ? "DID_STATUS_ACTIVE" : "DID_STATUS_INACTIVE", regionId: id.regionId, kycLevel: LEVELS[id.kycLevel], sub_account: "" } });
      }
      const [, contract = "", encoded = ""] = /\/contract\/([^/]+)\/smart\/(.+)$/.exec(url.pathname) ?? [];
      if (![BOOK, REGISTRY, BOND].includes(contract)) return route.fallback();
      const query = JSON.parse(Buffer.from(encoded.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")) as unknown;
      const answer = await chain.smartQuery(contract, query);
      return answer.ok ? json(200, { data: answer.value }) : json(500, { code: 2, message: `codespace wasm code 9: query wasm contract failed: ${String(answer.error.details?.["contractMessage"] ?? answer.error.message)}`, details: [] });
    },
  );

  /* ---- the website */
  const connect = value(
    await createTabConnect({
      serviceId: SHOP,
      key: operator,
      network: "testnet",
      secret: "a secret of the browser tests, longer than 32 bytes",
      contracts: { book: BOOK, registry: REGISTRY },
      siteUrl,
      appUrl: baseURL,
      usage: { cap: "0.5", denom: "umec", lasts: "30d" },
      plans: { pro: { tool: "pro", denom: "umec", every: "month", payments: 12 } },
      chain: chain as never,
      signing: chain.signer(operator.address) as never,
      signingFor: (key, feeGranter) => chain.signer(key.address, { feeGranter }) as never,
      fetchImpl: async (url, init) => {
        const answer = await relay(String(url), init?.method ?? "GET", typeof init?.body === "string" ? init.body : null, new Headers(init?.headers).get("authorization")?.slice("Bearer ".length));
        return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
      },
      logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
      ...options.connect,
    }),
  );
  const session: Shop["session"] = { customer: null };
  const serving: Shop["serving"] = {};
  const handler = connectHandler(connect, { customerOf: () => (session.customer === null ? null : { id: session.customer, account: `${session.customer}@example.com` }) });
  const asked: Shop["asked"] = [];
  const serve = (tab: Page, html = "<!doctype html><title>Shop</title><h1>The shop</h1>") => tab.route(`${siteUrl}/**`, async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    // What a careful website allows: its own scripts, no inline style, no call elsewhere.
    if (!pathname.startsWith("/tab/")) return route.fulfill({ status: 200, contentType: "text/html", headers: { "content-security-policy": "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self'" }, body: html });
    if (siteDown) return route.abort("connectionrefused");
    if (request.method() === "POST" && pathname === "/tab/answer") asked.push(JSON.parse(request.postData() ?? "{}") as Shop["asked"][number]);
    chain.time = seconds();
    const answer = await handler(new Request(request.url(), { method: request.method(), headers: await request.allHeaders(), ...(request.method() === "POST" ? { body: request.postData() ?? "" } : {}) }));
    const body = await answer.text();
    const changed = serving.change === undefined || answer.status !== 200 || pathname.endsWith(".js") ? body : JSON.stringify(serving.change(pathname, JSON.parse(body)));
    await route.fulfill({ status: answer.status, headers: Object.fromEntries(answer.headers), body: changed });
  });
  await serve(page);

  const leave = (payload: string, key: MeKey): string => put({ payload, publicKey: toHex(key.pubkey), signature: toHex(value(signConnectRequest(payload, key))), readKeyHash: "0".repeat(64) });
  return {
    chain,
    connect,
    world,
    relayed,
    asked,
    leave,
    serve,
    session,
    serving,
    invite: async (customer, invited = {}) => {
      chain.time = seconds();
      const { code, url, ticket } = value(await connect.invite(customer, invited));
      return { code: readConnectCode(code) ?? "", url, ticket };
    },
    agent: (name, changes = {}) => {
      const key = keyOf("a9");
      const now = seconds();
      const request: ConnectRequest = {
        chainId: "mechain_400-1",
        book: BOOK,
        kind: "agent",
        signer: key.address,
        service: null,
        services: null,
        key: Buffer.from(key.pubkey).toString("base64"),
        name,
        account: null,
        caps: [{ denom: "umec", max: "50000000" }],
        lasts: 30 * 86_400,
        plan: null,
        answerUrl: null,
        returnUrl: null,
        ref: null,
        issuedAt: now,
        expiresAt: now + 900,
        nonce: toHex(randomBytes(16)),
        ...changes,
      };
      const code = leave(value(writeConnectRequest(request)), key);
      // The terminal, waiting: it consents to whoever asks.
      const people = relayed.get(code)?.people;
      const set = people?.set.bind(people);
      if (people !== undefined && set !== undefined) {
        people.set = (did, signature) => set(did, signature ?? toHex(value(signAddAgentConsent({ chainId: request.chainId, book: request.book, ownerDid: did }, key))));
      }
      return { code, address: key.address };
    },
  };
}
