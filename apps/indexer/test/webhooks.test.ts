/**
 * Webhooks end to end: real signatures of both key styles, a real database, a
 * real receiver on this machine, and a clock the tests move.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { createServer as createSocketServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { connect as tlsConnect, type ConnectionOptions } from "node:tls";

import { MeKey, signWebhookRequest, type WebhookAction, type WebhookEventFilter } from "@tabai/chain";
import { ME_TESTNET } from "@tabai/shared";
import type { Hono } from "hono";

import { createApi } from "../src/api.js";
import { openDatabase, type Sql } from "../src/db.js";
import type { PublicEventView } from "../src/feed.js";
import { runTick, type TickReport } from "../src/ingest.js";
import { rebuild, rewindCursor } from "../src/store.js";
import * as s from "../src/v1/schemas.js";
import { WEBHOOK_ROUTES } from "../src/v1/webhook-routes.js";
import { createWebhookApi, repeatsChallenge } from "../src/webhooks/api.js";
import { checkEndpoint, createOutbound, isPublicAddress, type Outbound } from "../src/webhooks/outbound.js";
import { deriveSecret, messageHeaders, signMessage } from "../src/webhooks/secret.js";
import { GIVE_UP_AFTER_SECS, RETRY_WAITS_SECS, tickThenSend, WebhookSender } from "../src/webhooks/sender.js";
import { CONTRACTS, type FakeChain } from "./fake-chain.js";
import { postgresSkip, TEST_DATABASE_URL } from "./pg.js";
import { A, call, DID } from "./story.js";
import { catchUp, indexed, status } from "./world.js";

const skip = await postgresSkip();
const MASTER = "a master key of the tests, long enough";
const AUDIENCE = "https://api.example";

const keyFrom = (seed: number, kind: "secp256k1" | "ethsecp256k1" = "secp256k1"): MeKey => {
  const key = MeKey.fromPrivateKey(new Uint8Array(32).fill(seed), { kind });
  if (!key.ok) throw new Error(key.error.message);
  return key.value;
};
const OWNER = keyFrom(1);
const EVM_OWNER = keyFrom(1, "ethsecp256k1");
const STRANGER = keyFrom(2);

// ---------------------------------------------------------------- receiver

interface Received {
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

/** An endpoint on this machine that answers the challenge, and then as it is told. */
class Receiver {
  readonly got: Received[] = [];
  /** Status for the next messages; a function sees the message. */
  answer: number | ((message: Received) => number) = 204;
  challenge: (challenge: string, raw: string) => string = (challenge) => challenge;
  #server: Server | null = null;
  port = 0;

  async up(port = this.port): Promise<this> {
    this.#server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const message = JSON.parse(raw) as { type: string; data: { challenge?: string } };
        if (message.type === "webhook.challenge") return response.end(this.challenge(message.data.challenge ?? "", raw));
        const received = { headers: request.headers, body: raw };
        const code = typeof this.answer === "number" ? this.answer : this.answer(received);
        if (code >= 200 && code < 300) this.got.push(received);
        response.writeHead(code).end("an answer nobody reads");
      });
    });
    await new Promise<void>((done) => this.#server?.listen(port, "127.0.0.1", done));
    this.port = (this.#server.address() as AddressInfo).port;
    return this;
  }

  async down(): Promise<void> {
    const server = this.#server;
    this.#server = null;
    server?.closeAllConnections();
    if (server !== null) await new Promise((done) => server.close(done));
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}/hook`;
  }

  get events(): (PublicEventView & { type: string })[] {
    return this.got.map((message) => JSON.parse(message.body) as PublicEventView).filter((event) => !event.type.startsWith("webhook."));
  }

  get types(): string[] {
    return this.events.map((event) => event.type);
  }
}

/** Checks a message as the specification tells a receiver to, with nothing of ours. */
function verified(message: Received, secret: string): boolean {
  const { "webhook-id": id, "webhook-timestamp": at, "webhook-signature": signatures } = message.headers as Record<string, string>;
  const expected = createHmac("sha256", Buffer.from(secret.replace(/^whsec_/, ""), "base64")).update(`${id}.${at}.${message.body}`).digest("base64");
  return (signatures ?? "").split(" ").includes(`v1,${expected}`);
}

// ------------------------------------------------------------------- world

interface World {
  readonly sql: Sql;
  readonly chain: FakeChain;
  readonly app: Hono;
  readonly sender: WebhookSender;
  readonly receiver: Receiver;
  readonly clock: { at: number };
  /** Signs and sends one request as `tab webhook` does. */
  ask(action: WebhookAction, key: MeKey, options?: Ask): Promise<{ status: number; body: Record<string, unknown> }>;
  /** Plays one event on the chain and reads it into the index. */
  happen(...events: Parameters<typeof call>[1][]): Promise<void>;
  end(): Promise<void>;
}

interface Ask {
  id?: string;
  url?: string;
  filter?: Partial<WebhookEventFilter>;
  /** Changes what is sent after it was signed. */
  tamper?: Record<string, unknown>;
  chainId?: string;
  audience?: string;
  expiresIn?: number;
  nonce?: string;
}

let nonce = 0;

/** A signed request as a client sends it: the path and the body. */
function signed(action: WebhookAction, key: MeKey, at: number, receiverUrl: string, options: Ask = {}): { path: string; body: Record<string, unknown> } {
  nonce += 1;
  const url = action === "add" ? (options.url ?? receiverUrl) : null;
  const filter = action === "add" ? { types: ["*"], service: null, did: null, round: null, ...options.filter } : null;
  const request = {
    chainId: options.chainId ?? "mechain_400-1",
    audience: options.audience ?? AUDIENCE,
    action,
    address: key.address,
    id: options.id ?? null,
    url,
    filter,
    expiresAt: at + (options.expiresIn ?? 300),
    nonce: options.nonce ?? `nonce-of-the-tests-${nonce}`,
  };
  const signature = signWebhookRequest(request, key);
  if (!signature.ok) throw new Error(signature.error.message);
  return {
    path: (WEBHOOK_ROUTES.find((route) => route.operation === action)?.path ?? "").replace("{id}", options.id ?? ""),
    body: {
      address: key.address,
      publicKey: Buffer.from(key.pubkey).toString("hex"),
      signature: Buffer.from(signature.value).toString("hex"),
      expiresAt: request.expiresAt,
      nonce: request.nonce,
      ...(url === null ? {} : { url }),
      ...(filter === null ? {} : { filter }),
      ...options.tamper,
    },
  };
}

async function world(options: { outbound?: Outbound } = {}): Promise<World> {
  const { sql, chain } = await indexed();
  // The story's owner and its delivering service, held by keys that can sign.
  await sql`UPDATE indexer.owner SET main = ${OWNER.address} WHERE did = ${DID}`;
  await sql`INSERT INTO indexer.owner (did, main, frozen, registered_at, registered_height, delinquent_tabs)
    SELECT 'did:me:evm', ${EVM_OWNER.address}, frozen, registered_at, registered_height, 0 FROM indexer.owner WHERE did = ${DID}`;
  const receiver = await new Receiver().up();
  const clock = { at: 1_900_000_000 };
  const outbound = options.outbound ?? createOutbound({ local: true, timeoutMs: 400 });
  const now = () => clock.at;
  const sender = new WebhookSender({ sql, network: ME_TESTNET, masterKey: MASTER, outbound, now, random: () => 0.5, report: (event, detail) => assert.fail(`${event} ${JSON.stringify(detail)}`) });
  const webhooks = createWebhookApi({ sql, network: ME_TESTNET, masterKey: MASTER, audience: AUDIENCE, outbound, now });
  const app = createApi({ sql, network: ME_TESTNET, status: () => status(chain.height), v1: { perMinute: 1_000_000, webhooks } });
  const ask: World["ask"] = async (action, key, choices = {}) => {
    const { path, body } = signed(action, key, clock.at, receiver.url, choices);
    const response = await app.request(`/v1${path}`, { method: "POST", body: JSON.stringify(body) });
    const answer = (await response.json()) as Record<string, unknown>;
    const route = WEBHOOK_ROUTES.find((entry) => entry.operation === action);
    // Every answer is held to its published schema, failures too.
    const parsed = (response.ok ? route?.answer : s.ErrorAnswer)?.safeParse(answer);
    assert.ok(parsed?.success, `${action}: ${JSON.stringify(parsed?.error?.issues.slice(0, 2))} in ${JSON.stringify(answer)}`);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return { status: response.status, body: answer };
  };
  return {
    sql,
    chain,
    app,
    sender,
    receiver,
    clock,
    ask,
    happen: async (...events) => {
      chain.block([[call(CONTRACTS.book, ...events)]]);
      chain.idle(1);
      await catchUp(sql, chain);
    },
    end: async () => {
      await sender.stop();
      await receiver.down();
      await sql.end();
    },
  };
}

type Added = { webhook: { id: string; position: string; status: string; failure: Record<string, unknown> | null; pausedReason: string | null; secretVersion: number; previousSecretUntil: number | null; lastDeliveredId: string | null }; secret: string };
const data = <T>(answer: { body: Record<string, unknown> }): T => answer.body["data"] as T;
const code = (answer: { body: Record<string, unknown> }): string => (answer.body["error"] as { code: string }).code;
const listed = async (w: World, key = OWNER) => data<Added["webhook"][]>(await w.ask("list", key));

const frozen = (did = DID): Parameters<typeof call>[1] => ["unfrozen", { did }];
const limitSet = (limit: string, tier = "credit"): Parameters<typeof call>[1] => ["limit_refreshed", { did: DID, denom: "umec", tier, limit }];

// ----------------------------------------------------------- what is signed

test("a message is signed as the specification's own example is", () => {
  // The example of the Standard Webhooks specification.
  const secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
  const body = '{"test": 2432232314}';
  assert.equal(signMessage(secret, "msg_p5jXN8AQM9LWM0D4loKWxJek", 1614265330, body), "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  const headers = messageHeaders([secret, deriveSecret(MASTER, { chainId: "c", id: "i", version: 1 })], "a", 1, body);
  assert.equal(headers["webhook-signature"]?.split(" ").length, 2);
});

test("a secret is its own for every chain, subscription, version and master key, and the same each time", () => {
  const of = { chainId: "mechain_400-1", id: "wh_1", version: 1 };
  const secret = deriveSecret(MASTER, of);
  assert.match(secret, /^whsec_[A-Za-z0-9+/]{43}=$/);
  assert.equal(deriveSecret(MASTER, of), secret);
  const others = [deriveSecret(`${MASTER}.`, of), ...[{ chainId: "me-chain" }, { id: "wh_2" }, { version: 2 }].map((change) => deriveSecret(MASTER, { ...of, ...change }))];
  assert.equal(new Set([secret, ...others]).size, 5);
});

// ------------------------------------------------------------ where it goes

test("only hosts of the public internet are addresses a message may go to", () => {
  const refused = [
    "0.0.0.0", "10.1.2.3", "100.64.0.1", "100.127.255.255", "127.0.0.1", "127.9.9.9", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.0.0.1", "192.0.2.1",
    "192.88.99.1", "192.168.1.1", "198.18.0.1", "198.19.255.255", "198.51.100.1", "203.0.113.1", "224.0.0.1", "239.1.1.1", "240.0.0.1", "255.255.255.255",
    "::", "::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:8.8.8.8", "::ffff:a9fe:a9fe", "::7f00:1", "64:ff9b::a9fe:a9fe", "64:ff9b:1::1", "100::1", "2001::1", "2001:0:1::", "2001:db8::1",
    "2002:7f00:1::", "2002:a9fe:a9fe::1", "3fff::1", "fc00::1", "fd00:ec2::254", "fe80::1", "fec0::1", "ff02::1", "4000::1", "", "example.com", "1.2.3", "0x7f.1",
  ];
  for (const address of refused) assert.equal(isPublicAddress(address), false, address);
  for (const address of ["1.1.1.1", "8.8.8.8", "100.63.255.255", "100.128.0.1", "172.15.0.1", "172.32.0.1", "192.169.0.1", "223.255.255.255", "2606:4700:4700::1111", "2a00:1450:4001::1", "2001:4860:4860::8888"]) {
    assert.equal(isPublicAddress(address), true, address);
  }
});

test("an endpoint is https, on 443, by name, with nothing hidden in its URL", () => {
  assert.ok(checkEndpoint("https://hooks.example.com/a?b=c") instanceof URL);
  assert.ok(checkEndpoint("https://hooks.example.com:443/") instanceof URL);
  const refused = [
    "http://hooks.example.com/", "https://hooks.example.com:8443/", "https://user:pass@hooks.example.com/", "https://user@hooks.example.com/", "https://hooks.example.com/#part",
    "https://127.0.0.1/", "https://2130706433/", "https://0x7f000001/", "https://0177.0.0.1/", "https://127.1/", "https://[::1]/", "https://[::ffff:127.0.0.1]/", "https://8.8.8.8/",
    "https://localhost/", "https://metadata/", "https://hooks.example.com./", "ftp://hooks.example.com/", "file:///etc/passwd", "javascript:1", "hooks.example.com", "", `https://a.example/${"x".repeat(500)}`,
  ];
  for (const url of refused) assert.equal(typeof checkEndpoint(url), "string", url);
  // The development setting adds this machine and nothing else private.
  for (const url of ["http://127.0.0.1:44022/x", "http://localhost:44022/", "http://[::1]:44022/", "https://hooks.example.com/"]) assert.ok(checkEndpoint(url, true) instanceof URL, url);
  for (const url of ["http://10.0.0.1/", "http://169.254.169.254/latest/meta-data/", "http://hooks.example.com/", "http://192.168.1.1:80/"]) assert.equal(typeof checkEndpoint(url, true), "string", url);
});

test("a name that leads anywhere private is refused whole, and no connection is made", async () => {
  let connected = 0;
  // Node asks this for the socket only when no agent is named.
  const connect = {
    agent: undefined,
    createConnection: () => {
      connected += 1;
      throw new Error("connected");
    },
  };
  const reached = await createOutbound({ resolve: async () => ["1.1.1.1"], connect }).post("https://hooks.example.com/", "{}", {});
  assert.deepEqual([reached.ok, connected], [false, 1], "a public address would have been connected to");
  for (const addresses of [["127.0.0.1"], ["169.254.169.254"], ["10.0.0.5"], ["::ffff:169.254.169.254"], ["fd00:ec2::254"], ["1.1.1.1", "10.0.0.5"], ["2606:4700::1", "::1"]]) {
    const outbound = createOutbound({ resolve: async () => addresses, connect });
    const sent = await outbound.post("https://hooks.example.com/", "{}", {});
    assert.deepEqual(sent, { ok: false, status: null, reason: "the endpoint's name does not lead to a public address" });
  }
  // Checked for the local setting too, once the name is not this machine's.
  const local = createOutbound({ local: true, resolve: async () => ["192.168.0.9"], connect });
  assert.equal((await local.post("https://hooks.example.com/", "{}", {})).ok, false);
  assert.equal(connected, 1);
  for (const resolve of [async () => [], async () => Promise.reject(new Error("ENOTFOUND"))]) {
    assert.deepEqual(await createOutbound({ resolve }).post("https://hooks.example.com/", "{}", {}), { ok: false, status: null, reason: "the endpoint's name does not resolve" });
  }
});

/** A certificate for `hooks.example.com` that nobody else trusts, made for one run. */
function certificate(): { key: string; cert: string } {
  const dir = mkdtempSync(join(tmpdir(), "tab-webhook-test-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "2", "-subj", "/CN=hooks.example.com", "-addext", "subjectAltName=DNS:hooks.example.com"], { stdio: "ignore" });
    return { key: readFileSync(join(dir, "key.pem"), "utf8"), cert: readFileSync(join(dir, "cert.pem"), "utf8") };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

test("the connection goes to the address that was checked, by a certificate for the name", async () => {
  const { key, cert } = certificate();
  const hosts: string[] = [];
  const server = createTlsServer({ key, cert }, (request, response) => {
    hosts.push(String(request.headers.host));
    response.end("ok");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  const asked: ConnectionOptions[] = [];
  let lookups = 0;
  const outbound = (name: string, trust: boolean) =>
    createOutbound({
      // A name that would point at this machine if it were asked a second time.
      resolve: async () => {
        lookups += 1;
        return lookups % 2 === 1 ? ["93.184.215.14", "2606:4700::1"] : ["127.0.0.1"];
      },
      connect: {
        agent: undefined,
        createConnection: ((options: ConnectionOptions) => {
          asked.push({ ...options });
          return tlsConnect({ ...options, host: "127.0.0.1", port });
        }) as never,
        ...(trust ? { ca: cert } : {}),
      },
    }).post(`https://${name}/a?b=c`, "{}", {});
  try {
    assert.deepEqual(await outbound("hooks.example.com", true), { ok: true, status: 200, body: "" });
    assert.equal(lookups, 1);
    assert.deepEqual([asked[0]?.host, asked[0]?.port, asked[0]?.servername, hosts[0]], ["93.184.215.14", 443, "hooks.example.com", "hooks.example.com"]);
    lookups = 0;
    const refused = { ok: false, status: null, reason: "the endpoint's TLS certificate or handshake was not accepted" };
    assert.deepEqual(await outbound("other.example.com", true), refused, "a certificate for another name");
    lookups = 0;
    assert.deepEqual(await outbound("hooks.example.com", false), refused, "a certificate nobody vouches for");
    assert.equal(hosts.length, 1);
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

test("in the local setting an address in the URL is not given to TLS as a name", async () => {
  const asked: ConnectionOptions[] = [];
  const outbound = createOutbound({
    local: true,
    connect: {
      agent: undefined,
      createConnection: ((options: ConnectionOptions) => {
        asked.push({ ...options });
        throw new Error("no connection is needed here");
      }) as never,
    },
  });
  for (const url of ["https://127.0.0.1:44022/", "https://[::1]:44022/", "https://localhost:44022/"]) assert.equal((await outbound.post(url, "{}", {})).ok, false);
  assert.equal(asked.length, 3);
  assert.deepEqual(asked.map((options) => options.servername ?? ""), ["", "", "localhost"]);
});

test("redirects are not followed, five seconds is all there is, and the answer is not read", async () => {
  let elsewhere = 0;
  const other = await new Receiver().up();
  other.answer = () => {
    elsewhere += 1;
    return 200;
  };
  let mode = "";
  const server = createServer((request, response) => {
    request.resume();
    if (mode === "redirect") response.writeHead(307, { location: other.url }).end();
    else if (mode === "headers") return;
    else if (mode === "flood") {
      const more = (): void => void (response.destroyed || response.write("x".repeat(65_536), () => setImmediate(more)));
      more();
    } else if (mode === "drip") {
      response.write("ab");
      const timer = setInterval(() => response.write("c"), 20);
      response.on("close", () => clearInterval(timer));
    } else response.writeHead(Number(mode)).end("words of the other side");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const outbound = createOutbound({ local: true, timeoutMs: 250 });
  const post = async (next: string, read = false) => {
    mode = next;
    const started = Date.now();
    const sent = await outbound.post(url, "{}", {}, read);
    assert.ok(Date.now() - started < 1_000, next);
    return sent;
  };
  try {
    assert.deepEqual(await post("redirect"), { ok: false, status: 307, reason: "the endpoint answered 307, a redirect, which is not followed" });
    assert.equal(elsewhere, 0);
    assert.deepEqual(await post("500"), { ok: false, status: 500, reason: "the endpoint answered 500" });
    assert.deepEqual(await post("headers"), { ok: false, status: null, reason: "the endpoint did not answer in time" });
    assert.deepEqual(await post("flood"), { ok: true, status: 200, body: "" });
    const read = await post("flood", true);
    assert.ok(read.ok && read.body.length === 1024);
    assert.deepEqual(await post("drip"), { ok: true, status: 200, body: "" });
    assert.deepEqual(await post("drip", true), { ok: false, status: null, reason: "the endpoint did not answer in time" });
    // The name's lookup counts toward the same time.
    const slow = createOutbound({ timeoutMs: 100, resolve: () => new Promise(() => {}) });
    assert.deepEqual(await slow.post("https://hooks.example.com/", "{}", {}), { ok: false, status: null, reason: "the endpoint did not answer in time" });
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await other.down();
  }
  assert.deepEqual(await outbound.post(url, "{}", {}), { ok: false, status: null, reason: "the connection to the endpoint failed" });
});

/** Says raw bytes to every request, and nothing HTTP libraries would refuse to say. */
const SAYS: Readonly<Record<string, (socket: Socket) => void>> = {
  "101 with an upgrade": (socket) => socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"),
  "101 with an upgrade, then more": (socket) => socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n${"x".repeat(5_000)}`),
  "102 and silence": (socket) => socket.write("HTTP/1.1 102 Processing\r\n\r\n"),
  "102 without end": (socket) => {
    const timer = setInterval(() => socket.write("HTTP/1.1 102 Processing\r\n\r\n"), 20);
    socket.on("close", () => clearInterval(timer));
  },
  "half a head": (socket) => socket.write("HTTP/1.1 200 OK\r\nContent-Le"),
  "nothing HTTP": (socket) => socket.write("hello\r\n\r\n"),
  "an end without a word": (socket) => socket.end(),
  "a 500 whose body never comes": (socket) => socket.write("HTTP/1.1 500 No\r\nContent-Length: 10\r\n\r\n"),
  "a 200 whose body never comes": (socket) => socket.write("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n"),
  "103 and then 204": (socket) => socket.write("HTTP/1.1 103 Early Hints\r\nLink: </a>\r\n\r\nHTTP/1.1 204 No Content\r\n\r\n"),
};

test("whatever an endpoint says, a send ends within its time, says what happened, and leaves no connection open", { timeout: 60_000 }, async () => {
  const sockets = new Set<Socket>();
  let says = "";
  const server = createSocketServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.once("data", () => SAYS[says]?.(socket));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const outbound = createOutbound({ local: true, timeoutMs: 250 });
  const late = "the endpoint did not answer in time";
  const broken = "the connection to the endpoint failed";
  const expected: Readonly<Record<string, readonly [plain: string | number, reading: string | number]>> = {
    "101 with an upgrade": ["the endpoint answered 101", "the endpoint answered 101"],
    "101 with an upgrade, then more": ["the endpoint answered 101", "the endpoint answered 101"],
    "102 and silence": [late, late],
    "102 without end": [late, late],
    "half a head": [late, late],
    "nothing HTTP": [broken, broken],
    "an end without a word": [broken, broken],
    "a 500 whose body never comes": ["the endpoint answered 500", "the endpoint answered 500"],
    // Only a challenge's answer is read, so only there does the body matter.
    "a 200 whose body never comes": [200, late],
    "103 and then 204": [204, 204],
  };
  try {
    assert.deepEqual(Object.keys(expected), Object.keys(SAYS));
    for (says of Object.keys(SAYS)) {
      for (const [i, reading] of [false, true].entries()) {
        const started = Date.now();
        const sent = await Promise.race([outbound.post(url, "{}", {}, reading), new Promise<"never">((done) => setTimeout(() => done("never"), 2_000))]);
        assert.notEqual(sent, "never", `${says}: the send does not end`);
        assert.ok(Date.now() - started < 1_000, says);
        if (sent !== "never") assert.equal(sent.ok ? sent.status : sent.reason, expected[says]?.[i], says);
        for (let waits = 0; waits < 50 && sockets.size > 0; waits += 1) await new Promise((done) => setTimeout(done, 10));
        assert.equal(sockets.size, 0, `${says}: the connection is still open`);
      }
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((done) => server.close(done));
  }
});

test("an endpoint agrees by the challenge alone; one that sends everything back has not", () => {
  const challenge = "abcDEF123";
  for (const answer of [challenge, `${challenge}\n`, `"${challenge}"`, `{"challenge":"${challenge}"}`]) assert.ok(repeatsChallenge(answer, challenge), answer);
  for (const answer of ["", "ok", "abcDEF124", `{"type":"webhook.challenge","data":{"challenge":"${challenge}"}}`, `{"challenge":"${challenge}","x":1}`, `[${JSON.stringify(challenge)}]`, "null", `got ${challenge}`]) {
    assert.equal(repeatsChallenge(answer, challenge), false, answer);
  }
});

// ------------------------------------------------------------ subscriptions

test("a person subscribes with either key style, sees the secret once, and gets what happens next, signed", { skip }, async () => {
  const w = await world();
  try {
    for (const key of [OWNER, EVM_OWNER]) {
      w.receiver.got.length = 0;
      const answer = await w.ask("add", key, { filter: { types: ["owner.*"], did: DID } });
      assert.equal(answer.status, 201, JSON.stringify(answer.body));
      const { webhook, secret } = data<Added>(answer);
      assert.match(secret, /^whsec_/);
      const [mine] = await listed(w, key);
      assert.deepEqual(mine, webhook);
      assert.doesNotMatch(JSON.stringify(mine), /whsec_/);
      // Nothing from before it was made: the story's own events are not sent.
      assert.equal(await w.sender.drain(), 0);
      await w.happen(frozen(), ["guardian_set", { did: DID, guardian: "none" }], frozen("did:me:other"));
      assert.equal(await w.sender.drain(), 2);
      assert.deepEqual(w.receiver.types, ["owner.unfrozen", "owner.guardian_set"]);
      for (const message of w.receiver.got) {
        assert.ok(verified(message, secret));
        assert.equal(verified({ ...message, body: `${message.body} ` }, secret), false);
        const event = JSON.parse(message.body) as PublicEventView;
        assert.equal(message.headers["webhook-id"], event.id);
        assert.equal(message.headers["webhook-timestamp"], String(w.clock.at));
        assert.equal(message.headers["content-type"], "application/json");
      }
      // The body is the feed's event, to the byte.
      const feed = (await (await w.app.request("/v1/events?type=owner.*&limit=200")).json()) as { data: PublicEventView[] };
      assert.ok(w.receiver.got.every((message) => feed.data.some((event) => JSON.stringify(event) === message.body)));
      assert.equal((await listed(w, key))[0]?.lastDeliveredId, w.receiver.events.at(-1)?.id);
      assert.equal(data<{ removed: boolean }>(await w.ask("remove", key, { id: webhook.id })).removed, true);
      assert.deepEqual(await listed(w, key), []);
    }
    // The secret is nowhere in the database.
    const stored = await w.sql`SELECT row_to_json(w)::text AS row FROM indexer.webhook w`;
    assert.equal(stored.some((row) => String(row["row"]).includes("whsec_")), false);
  } finally {
    await w.end();
  }
});

test("every part in Tab may subscribe, and nobody else", { skip }, async () => {
  const w = await world();
  try {
    const roles: [string, (address: string) => Promise<unknown>][] = [
      ["a service's owner", (address) => w.sql`UPDATE indexer.service SET owner = ${address} WHERE service_id = ${A}`],
      ["a service's operator", (address) => w.sql`UPDATE indexer.service SET operator = ${address} WHERE service_id = ${A}`],
      ["an agent", (address) => w.sql`UPDATE indexer.agent SET agent = ${address}, revoked = false WHERE agent = (SELECT min(agent) FROM indexer.agent)`],
      ["a round's creator", (address) => w.sql`UPDATE indexer.round SET creator = ${address} WHERE round_id = 1`],
      ["a round's approver", (address) => w.sql`UPDATE indexer.round SET approvers = array_append(approvers, ${address}) WHERE round_id = 1`],
    ];
    for (const [index, [role, grant]] of roles.entries()) {
      const key = keyFrom(20 + index);
      const before = await w.ask("add", key);
      assert.deepEqual([before.status, code(before)], [403, "NO_PART_IN_TAB"], role);
      await grant(key.address);
      assert.equal((await w.ask("add", key)).status, 201, role);
    }
    // A revoked agent may not start one, and may still look after the one it has.
    const agent = keyFrom(22);
    await w.sql`UPDATE indexer.agent SET revoked = true WHERE agent = ${agent.address}`;
    assert.equal(code(await w.ask("add", agent)), "NO_PART_IN_TAB");
    assert.equal((await listed(w, agent)).length, 1);
    assert.equal(code(await w.ask("list", STRANGER)), "NO_PART_IN_TAB");
    // Nothing was stored for those without a part, nor sent to an endpoint for them.
    assert.equal((await w.sql`SELECT 1 FROM indexer.webhook WHERE address = ${STRANGER.address}`).length, 0);
  } finally {
    await w.end();
  }
});

test("a request is refused when it was signed for something else, too long ago, too far ahead, or before", { skip }, async () => {
  const w = await world();
  try {
    let challenged = 0;
    w.receiver.challenge = (challenge) => {
      challenged += 1;
      return challenge;
    };
    const add = (options: Ask = {}, key = OWNER) => w.ask("add", key, options);
    const refused: [string, number, string][] = [];
    const expect = (answer: { status: number; body: Record<string, unknown> }, status_: number, name: string) => {
      assert.deepEqual([answer.status, code(answer)], [status_, name]);
      refused.push([name, status_, ""]);
    };
    expect(await add({ chainId: "me-chain" }), 403, "SIGNATURE_INVALID");
    expect(await add({ audience: "https://other.example" }), 403, "SIGNATURE_INVALID");
    expect(await add({ tamper: { url: "http://127.0.0.1:1/other" } }), 403, "SIGNATURE_INVALID");
    expect(await add({ tamper: { filter: { types: ["*"], service: A, did: null, round: null } } }), 403, "SIGNATURE_INVALID");
    expect(await add({ tamper: { address: EVM_OWNER.address } }), 403, "SIGNATURE_INVALID");
    expect(await add({ tamper: { publicKey: Buffer.from(STRANGER.pubkey).toString("hex") } }), 403, "SIGNATURE_INVALID");
    expect(await add({ tamper: { signature: "0".repeat(128) } }), 403, "SIGNATURE_INVALID");
    expect(await add({ expiresIn: 0 }), 403, "REQUEST_EXPIRED");
    expect(await add({ expiresIn: 3_600 }), 400, "EXPIRES_AT_INVALID");
    expect(await add({ url: "http://10.0.0.1/" }), 400, "URL_INVALID");
    expect(await add({ url: "http://user:secret@127.0.0.1/" }), 400, "URL_INVALID");
    expect(await add({ filter: { types: ["settled"] } }), 400, "FILTER_INVALID");
    // Signed as sent, and still nothing a row can hold.
    for (const bad of ["\u0000", "\u001f", "\ud800"]) {
      expect(await add({ url: `${w.receiver.url}/${bad}` }), 400, "URL_INVALID");
      expect(await add({ filter: { did: `a${bad}` } }), 400, "FILTER_INVALID");
    }
    expect(await add({ tamper: { extra: 1 } }), 400, "EXTRA_INVALID");
    expect(await add({ tamper: { nonce: "short" } }), 400, "NONCE_INVALID");
    expect(await add({}, STRANGER), 403, "NO_PART_IN_TAB");
    assert.equal(challenged, 0, "nothing was sent for a request that was refused");

    // Once is all a signature is good for, also when what it asked for failed.
    const { path, body } = signed("add", OWNER, w.clock.at, w.receiver.url);
    const post = async (change: Record<string, unknown> = {}) => {
      const response = await w.app.request(`/v1${path}`, { method: "POST", body: JSON.stringify({ ...body, ...change }) });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    assert.equal((await post()).status, 201);
    expect(await post(), 403, "REQUEST_REPLAYED");
    // The other valid signature of the same text (s negated) is the same request.
    const order = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const signature = String(body["signature"]);
    const flipped = signature.slice(0, 64) + (order - BigInt(`0x${signature.slice(64)}`)).toString(16).padStart(64, "0");
    expect(await post({ signature: flipped }), 403, "REQUEST_REPLAYED");
    assert.equal(challenged, 1);
    // What was taken is forgotten only after it could no longer be used.
    w.clock.at += 299;
    expect(await post(), 403, "REQUEST_REPLAYED");
    w.clock.at += 2;
    expect(await post(), 403, "REQUEST_EXPIRED");
    await w.ask("list", OWNER);
    assert.equal((await w.sql`SELECT 1 FROM indexer.webhook_request`).length, 1);

    const large = await w.app.request("/v1/webhooks", { method: "POST", body: JSON.stringify({ ...body, url: "x".repeat(9_000) }) });
    assert.equal(large.status, 413);
    const text = await w.app.request("/v1/webhooks", { method: "POST", body: "not json" });
    assert.deepEqual([text.status, code({ body: (await text.json()) as Record<string, unknown> })], [400, "BODY_INVALID"]);
  } finally {
    await w.end();
  }
});

test("an endpoint that does not repeat the challenge gets nothing", { skip }, async () => {
  const w = await world();
  try {
    for (const [answer, why] of [
      [(_: string, raw: string) => raw, /answered something else/],
      [() => "ok", /answered something else/],
    ] as const) {
      w.receiver.challenge = answer;
      const refused = await w.ask("add", OWNER);
      assert.deepEqual([refused.status, code(refused)], [409, "CHALLENGE_FAILED"]);
      assert.match(JSON.stringify(refused.body), why);
    }
    await w.receiver.down();
    assert.match(JSON.stringify((await w.ask("add", OWNER)).body), /the connection to the endpoint failed/);
    assert.deepEqual(await listed(w), []);
  } finally {
    await w.end();
  }
});

test("an address holds five, however many are asked for at once, and only its own", { skip }, async () => {
  const w = await world();
  try {
    const answers = await Promise.all(Array.from({ length: 8 }, () => w.ask("add", OWNER)));
    assert.equal(answers.filter((answer) => answer.status === 201).length, 5);
    assert.ok(answers.every((answer) => answer.status === 201 || code(answer) === "TOO_MANY_WEBHOOKS"));
    const [first] = await listed(w);
    const id = first?.id ?? "";
    for (const action of ["test", "rotate", "remove"] as const) {
      const answer = await w.ask(action, EVM_OWNER, { id });
      assert.deepEqual([answer.status, code(answer)], [404, "WEBHOOK_NOT_FOUND"], action);
    }
    assert.equal((await w.ask("remove", OWNER, { id })).status, 200);
    assert.equal(code(await w.ask("remove", OWNER, { id })), "WEBHOOK_NOT_FOUND");
    assert.equal((await w.ask("add", OWNER)).status, 201);
    assert.equal(code(await w.ask("add", OWNER)), "TOO_MANY_WEBHOOKS");
  } finally {
    await w.end();
  }
});

test("without the master key the webhook routes answer 503 and the rest is as it was", { skip }, async () => {
  const w = await world();
  try {
    const off = createApi({ sql: w.sql, network: ME_TESTNET, status: () => status(w.chain.height) });
    for (const route of WEBHOOK_ROUTES) {
      const answer = await off.request(`/v1${route.path.replace("{id}", `wh_${"0".repeat(32)}`)}`, { method: "POST", body: "{}" });
      assert.equal(answer.status, 503, route.path);
      assert.equal(s.ErrorAnswer.parse(await answer.json()).error.code, "WEBHOOKS_OFF");
    }
    assert.equal((await off.request("/v1/events")).status, 200);
    assert.equal((await off.request("/v1/services")).status, 200);
  } finally {
    await w.end();
  }
});

// ------------------------------------------------------------------ sending

test("a limit computed again is not news; one that changed is", { skip }, async () => {
  const w = await world();
  try {
    await w.ask("add", OWNER, { filter: { types: ["credit.limit_set"] } });
    await w.happen(limitSet("77"));
    await w.happen(limitSet("77"), limitSet("77"));
    await w.happen(limitSet("77", "verified"), ["limit_refreshed", { did: DID, denom: "uusdt", tier: "credit", limit: "77" }], limitSet("90", "verified"), limitSet("90", "verified"));
    await w.sender.drain();
    assert.deepEqual(w.receiver.events.map(({ data: { denom, tier, limit } }) => [denom, tier, limit]), [["umec", "credit", "77"], ["umec", "verified", "77"], ["uusdt", "credit", "77"], ["umec", "verified", "90"]]);
    // The one it began from was in the feed before the subscription, so the same limit again would not have been sent.
    const feed = (await (await w.app.request("/v1/events?type=credit.limit_set&limit=200")).json()) as { data: unknown[] };
    assert.ok(feed.data.length > 7, "the feed itself keeps every one");
  } finally {
    await w.end();
  }
});

test("an endpoint that is down is tried again with growing waits, in order, and misses nothing", { skip }, async () => {
  const w = await world();
  try {
    const { secret } = data<Added>(await w.ask("add", OWNER, { filter: { types: ["owner.unfrozen"] } }));
    await w.receiver.down();
    await w.happen(frozen());
    await w.happen(frozen("did:me:evm"));
    const waits: number[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      assert.equal(await w.sender.drain(), 0);
      const { failure } = (await listed(w))[0] as Added["webhook"];
      assert.equal(failure?.["count"], attempt + 1);
      assert.equal(failure?.["reason"], "the connection to the endpoint failed");
      waits.push(Number(failure?.["nextAttemptAt"]) - w.clock.at);
      // Before its time it is left alone.
      w.clock.at += (waits.at(-1) as number) - 1;
      await w.sender.drain();
      assert.equal(((await listed(w))[0]?.failure as Record<string, unknown>)["count"], attempt + 1);
      w.clock.at += 1;
    }
    assert.deepEqual(waits, RETRY_WAITS_SECS.slice(0, 5));

    await w.receiver.up();
    await w.happen(frozen());
    assert.equal(await w.sender.drain(), 3);
    assert.deepEqual(w.receiver.events.map((event) => event.data["did"]), [DID, "did:me:evm", DID]);
    assert.ok(w.receiver.got.every((message) => verified(message, secret)));
    assert.equal(new Set(w.receiver.events.map((event) => event.id)).size, 3);
    const [after] = await listed(w);
    assert.deepEqual([after?.failure, after?.status], [null, "active"]);
  } finally {
    await w.end();
  }
});

test("after a day of failures it is paused with the reason, and a test that is taken starts it again from its place", { skip }, async () => {
  const w = await world();
  try {
    const { webhook } = data<Added>(await w.ask("add", OWNER, { filter: { types: ["owner.unfrozen"] } }));
    const { id } = webhook;
    w.receiver.answer = 500;
    await w.happen(frozen());
    const started = w.clock.at;
    let tries = 0;
    for (; tries < 100; tries += 1) {
      await w.sender.drain();
      const [row] = await listed(w);
      if (row?.status === "paused") break;
      w.clock.at = Number(row?.failure?.["nextAttemptAt"]);
    }
    assert.equal(w.clock.at - started, GIVE_UP_AFTER_SECS, "the last try is a day after the first");
    assert.ok(tries > 8 && tries < 20, `${tries} tries`);
    const [paused] = await listed(w);
    assert.equal(paused?.pausedReason, "the endpoint took nothing for a day; the last time, the endpoint answered 500");
    assert.equal(paused?.position, webhook.position, "it keeps its place");
    w.clock.at += 1_000_000;
    assert.equal(await w.sender.drain(), 0);

    // A test that fails changes nothing.
    const failed = data<{ delivered: boolean; reason: string; webhook: { status: string } }>(await w.ask("test", OWNER, { id }));
    assert.deepEqual([failed.delivered, failed.reason, failed.webhook.status], [false, "the endpoint answered 500", "paused"]);

    w.receiver.answer = 200;
    await w.happen(frozen("did:me:evm"));
    const passed = data<{ delivered: boolean; webhook: { status: string; pausedReason: null } }>(await w.ask("test", OWNER, { id }));
    assert.deepEqual([passed.delivered, passed.webhook.status, passed.webhook.pausedReason], [true, "active", null]);
    assert.equal((JSON.parse(w.receiver.got[0]?.body ?? "{}") as { type: string }).type, "webhook.test");
    assert.equal(await w.sender.drain(), 2);
    assert.deepEqual(w.receiver.events.map((event) => event.data["did"]), [DID, "did:me:evm"]);
  } finally {
    await w.end();
  }
});

test("an endpoint that says it is gone is paused at once", { skip }, async () => {
  const w = await world();
  try {
    await w.ask("add", OWNER);
    w.receiver.answer = 410;
    await w.happen(frozen());
    await w.sender.drain();
    const [row] = await listed(w);
    assert.deepEqual([row?.status, row?.pausedReason], ["paused", "the endpoint answered 410, which means it is gone"]);
  } finally {
    await w.end();
  }
});

test("one endpoint that is down holds back no other", { skip }, async () => {
  const w = await world();
  const other = await new Receiver().up();
  try {
    await w.ask("add", OWNER);
    await w.ask("add", EVM_OWNER, { url: other.url });
    w.receiver.answer = 503;
    for (let i = 0; i < 4; i += 1) await w.happen(frozen());
    await w.sender.drain();
    assert.deepEqual([w.receiver.got.length, other.types.length], [0, 4]);
  } finally {
    await other.down();
    await w.end();
  }
});

test("a rescan, a rebuild and an event found late never send anything twice", { skip }, async () => {
  const w = await world();
  try {
    await w.ask("add", OWNER, { filter: { types: ["owner.unfrozen"] } });
    await w.happen(frozen());
    // The node's search misses this block at first.
    const late = w.chain.height + 1;
    w.chain.searchLagsAt.add(late);
    await w.happen(frozen("did:me:late"));
    await w.happen(frozen("did:me:evm"));
    await w.sender.drain();
    assert.deepEqual(w.receiver.events.map((event) => event.data["did"]), [DID, "did:me:evm"]);

    await rebuild(w.sql);
    await rewindCursor(w.sql, 101);
    await catchUp(w.sql, w.chain);
    assert.equal(await w.sender.drain(), 0);

    w.chain.searchLagsAt.clear();
    await rewindCursor(w.sql, late);
    await catchUp(w.sql, w.chain);
    await rebuild(w.sql);
    assert.equal(await w.sender.drain(), 1);
    assert.deepEqual(w.receiver.events.map((event) => event.data["did"]), [DID, "did:me:evm", "did:me:late"]);
  } finally {
    await w.end();
  }
});

test("a rotated secret signs at once, beside the old one for a day", { skip }, async () => {
  const w = await world();
  try {
    const first = data<Added>(await w.ask("add", OWNER, { filter: { types: ["owner.unfrozen"] } }));
    const second = data<Added>(await w.ask("rotate", OWNER, { id: first.webhook.id }));
    assert.notEqual(second.secret, first.secret);
    assert.deepEqual([second.webhook.secretVersion, second.webhook.previousSecretUntil], [2, w.clock.at + 86_400]);
    await w.happen(frozen());
    await w.sender.drain();
    w.clock.at += 86_400;
    await w.happen(frozen());
    await w.sender.drain();
    const [during, after] = w.receiver.got as [Received, Received];
    assert.deepEqual([verified(during, first.secret), verified(during, second.secret)], [true, true]);
    assert.deepEqual([verified(after, first.secret), verified(after, second.secret)], [false, true]);
    assert.equal((await listed(w))[0]?.previousSecretUntil, null);
  } finally {
    await w.end();
  }
});

test("two processes share the work, and one that dies mid-message costs one repeat with the same id", { skip }, async () => {
  const w = await world();
  try {
    await w.ask("add", OWNER, { filter: { types: ["owner.unfrozen"] } });
    for (let i = 0; i < 6; i += 1) await w.happen(frozen());
    const now = () => w.clock.at;
    const deps = { sql: w.sql, network: ME_TESTNET, masterKey: MASTER, now };
    const outbound = createOutbound({ local: true, timeoutMs: 400 });
    await Promise.all([new WebhookSender({ ...deps, outbound }).drain(), new WebhookSender({ ...deps, outbound }).drain(), w.sender.drain()]);
    assert.equal(w.receiver.events.length, 6);
    assert.equal(new Set(w.receiver.events.map((event) => event.id)).size, 6);

    // The endpoint took the message, and the process died before it could write that down.
    await w.happen(frozen());
    const dying = new WebhookSender({
      ...deps,
      outbound: { local: true, post: async (...message) => { await outbound.post(...message); throw new Error("killed"); } },
      report: () => {},
    });
    await dying.drain();
    await w.sql`UPDATE indexer.webhook SET lease = 'the dead one', lease_until = ${w.clock.at + 60}`;
    assert.equal(await w.sender.drain(), 0, "its lease still stands");
    w.clock.at += 60;
    assert.equal(await w.sender.drain(), 1);
    const ids = w.receiver.events.map((event) => event.id);
    assert.equal(ids.length, 8);
    assert.equal(ids[6], ids[7]);
  } finally {
    await w.end();
  }
});

test("removed or rotated in the middle of a turn counts from the next message", { skip }, async () => {
  const w = await world();
  try {
    const { webhook, secret } = data<Added>(await w.ask("add", OWNER, { filter: { types: ["owner.unfrozen"] } }));
    for (let i = 0; i < 3; i += 1) await w.happen(frozen());
    const outbound = createOutbound({ local: true });
    let sent = 0;
    const sender = new WebhookSender({
      sql: w.sql,
      network: ME_TESTNET,
      masterKey: MASTER,
      now: () => w.clock.at,
      outbound: {
        local: true,
        post: async (...message) => {
          const result = await outbound.post(...message);
          sent += 1;
          if (sent === 1) await w.ask("rotate", OWNER, { id: webhook.id });
          if (sent === 2) await w.ask("remove", OWNER, { id: webhook.id });
          return result;
        },
      },
    });
    await sender.drain();
    assert.equal(sent, 2);
    assert.equal(String(w.receiver.got[0]?.headers["webhook-signature"]).split(" ").length, 1);
    assert.equal(String(w.receiver.got[1]?.headers["webhook-signature"]).split(" ").length, 2);
    assert.ok(w.receiver.got.every((message) => verified(message, secret)));
  } finally {
    await w.end();
  }
});

test("on its own timer it sends when it is poked, and stops cleanly", { skip }, async () => {
  const w = await world();
  try {
    await w.ask("add", OWNER, { filter: { types: ["owner.unfrozen"] } });
    w.sender.start(60_000);
    await new Promise((done) => setTimeout(done, 50));
    await w.happen(frozen());
    w.sender.poke();
    for (let i = 0; i < 100 && w.receiver.got.length === 0; i += 1) await new Promise((done) => setTimeout(done, 20));
    assert.deepEqual(w.receiver.types, ["owner.unfrozen"]);
    await w.sender.stop();
    await w.happen(frozen());
    w.sender.poke();
    await new Promise((done) => setTimeout(done, 100));
    assert.equal(w.receiver.got.length, 1);
  } finally {
    await w.end();
  }
});

test("a drain ends with its budget and goes on where it stopped", { skip }, async () => {
  const w = await world();
  try {
    await w.ask("add", OWNER, { filter: { types: ["owner.unfrozen"] } });
    for (let i = 0; i < 5; i += 1) await w.happen(frozen());
    const outbound = createOutbound({ local: true });
    const slow = new WebhookSender({
      sql: w.sql,
      network: ME_TESTNET,
      masterKey: MASTER,
      now: () => w.clock.at,
      outbound: { local: true, post: async (...message) => { await new Promise((done) => setTimeout(done, 60)); return outbound.post(...message); } },
    });
    const first = await slow.drain(100);
    assert.ok(first >= 1 && first < 5, `${first} sent`);
    await w.sender.drain();
    assert.equal(new Set(w.receiver.events.map((event) => event.id)).size, 5);
    assert.equal(w.receiver.got.length, 5);
  } finally {
    await w.end();
  }
});

test("a process that ingests on request sends inside the tick, and the tick answers what it always did", { skip }, async () => {
  const w = await world();
  try {
    await w.ask("add", OWNER, { filter: { types: ["owner.unfrozen"] } });
    let fails = false;
    let ran: TickReport | null = null;
    const tick = async () => {
      if (fails) return null;
      ran = await runTick({ sql: w.sql, source: w.chain, state: w.chain, contracts: CONTRACTS }, { startHeight: 101, chunkHeights: 1000, confirmations: 1 });
      return ran;
    };
    const secret = "a tick secret of the tests, long";
    const app = createApi({ sql: w.sql, network: ME_TESTNET, status: () => status(w.chain.height), tick: { secret, run: tickThenSend(tick, w.sender) } });
    const post = () => app.request("/tick", { method: "POST", headers: { "x-indexer-secret": secret } });

    w.chain.block([[call(CONTRACTS.book, frozen())]]);
    w.chain.idle(1);
    const answers = await Promise.all([post(), post()]);
    for (const answer of answers) assert.deepEqual(await answer.json(), JSON.parse(JSON.stringify(ran)));
    assert.deepEqual(w.receiver.types, ["owner.unfrozen"]);

    // The endpoint was down; its retry comes due during a tick whose own read of the chain fails.
    await w.receiver.down();
    w.chain.block([[call(CONTRACTS.book, frozen("did:me:evm"))]]);
    w.chain.idle(1);
    assert.equal((await post()).status, 200);
    await w.receiver.up();
    w.clock.at += RETRY_WAITS_SECS[0] as number;
    fails = true;
    assert.equal((await post()).status, 503);
    assert.equal(w.receiver.events.length, 2);
  } finally {
    await w.end();
  }
});

test("a database that fails ends a drain with a report, never an error", { skip }, async () => {
  const w = await world();
  const broken = openDatabase(TEST_DATABASE_URL as string, { max: 1 });
  try {
    await broken.end();
    const reports: string[] = [];
    const sender = new WebhookSender({ sql: broken, network: ME_TESTNET, masterKey: MASTER, outbound: createOutbound({ local: true }), report: (event) => reports.push(event) });
    assert.equal(await sender.drain(), 0);
    assert.ok(reports.length > 0 && reports.every((event) => event === "webhook_drain_failed"));
  } finally {
    await w.end();
  }
});

test("a send that never ends holds back neither the drain, nor the ingest of a process that sends in its ticks, nor a stop", { skip, timeout: 60_000 }, async () => {
  const w = await world();
  const reports: string[] = [];
  let asked = 0;
  const sender = new WebhookSender({
    sql: w.sql,
    network: ME_TESTNET,
    masterKey: MASTER,
    now: () => w.clock.at,
    outbound: { local: true, post: () => ((asked += 1), new Promise(() => {})) },
    report: (event) => reports.push(event),
    graceMs: 200,
  });
  const indexTick = () => runTick({ sql: w.sql, source: w.chain, state: w.chain, contracts: CONTRACTS }, { startHeight: 101, chunkHeights: 1000, confirmations: 1 });
  const app = createApi({ sql: w.sql, network: ME_TESTNET, status: () => status(w.chain.height), tick: { secret: "s", run: tickThenSend(indexTick, sender, 100) } });
  const tick = async (): Promise<TickReport> => {
    const answer = await Promise.race([app.request("/tick", { method: "POST", headers: { authorization: "Bearer s" } }), new Promise<null>((done) => setTimeout(() => done(null), 5_000))]);
    assert.ok(answer !== null, "the tick does not answer");
    return (await answer.json()) as TickReport;
  };
  try {
    await w.ask("add", OWNER, { filter: { types: ["owner.unfrozen"] } });
    for (let i = 1; i <= 3; i += 1) {
      w.chain.block([[call(CONTRACTS.book, frozen())]]);
      w.chain.idle(1);
      assert.equal((await tick()).toHeight, w.chain.height - 1, "the index goes on");
    }
    assert.deepEqual([asked, reports], [1, ["webhook_drain_late"]], "its lease keeps the next ticks from trying it at once");
    // The lease runs out, and it is tried again.
    w.clock.at += 61;
    await tick();
    assert.equal(asked, 2);
    w.clock.at += 61;
    sender.start(60_000);
    for (let i = 0; i < 100 && asked < 3; i += 1) await new Promise((done) => setTimeout(done, 10));
    assert.equal(asked, 3);
    const stopped = await Promise.race([sender.stop().then(() => true), new Promise<false>((done) => setTimeout(() => done(false), 2_000))]);
    assert.ok(stopped, "a stop does not wait for it");
  } finally {
    await w.end();
  }
});

/** How many others may start their message between a worker's claim of a turn and its own first message: what the log below shows. */
const BESIDE = 3;

/** Subscriptions put straight into the table, one per name, and a sender whose endpoints take the time their name says. */
async function crowd(w: World, names: readonly (readonly [address: string, name: string])[], takes: (name: string) => number, turnMs: number) {
  const log: string[] = [];
  for (const [i, [address, name]] of names.entries()) {
    await w.sql`INSERT INTO indexer.webhook (id, address, url, types, created_at, position)
      SELECT ${`wh_${String(i).padStart(3, "0")}`}, ${address}, ${name}, ARRAY['owner.unfrozen'], 1, last_seq FROM indexer.feed_state`;
  }
  const outbound: Outbound = {
    local: true,
    post: async (name) => {
      log.push(name);
      await new Promise((done) => setTimeout(done, takes(name)));
      return { ok: true, status: 204, body: "" };
    },
  };
  const sender = new WebhookSender({ sql: w.sql, network: ME_TESTNET, masterKey: MASTER, outbound, now: () => w.clock.at, turnMs, report: (event, detail) => assert.fail(`${event} ${JSON.stringify(detail)}`) });
  return { sender, log };
}

test("thirty slow endpoints of one party hold back nobody else's", { skip, timeout: 60_000 }, async () => {
  const w = await world();
  try {
    // Six addresses with five each, all before the one that answers at once.
    const slow = Array.from({ length: 30 }, (_, i) => [`me1slow${i % 6}`, `slow ${i}`] as const);
    // One message is more than a turn for them, and the quick one is far from the 100 ms that count as slow, on a busy machine too.
    let slowTakes = 320;
    const { sender, log } = await crowd(w, [...slow, ["me1quick", "quick"]], (name) => (name === "quick" ? 0 : slowTakes), 300);
    const slowOnes = async () => (await w.sql<{ url: string }[]>`SELECT url FROM indexer.webhook WHERE slow ORDER BY id`).map((row) => row.url);
    await w.happen(frozen());
    await sender.drain();
    // Nobody is known to be slow yet, so it is one turn for each of the seven addresses.
    assert.ok(log.indexOf("quick") >= 0 && log.indexOf("quick") <= 6 + BESIDE, `the quick one came at ${log.indexOf("quick")}`);
    assert.deepEqual(await slowOnes(), slow.map(([, name]) => name));

    // Now they are known, and wait behind it, even when it is the one that had a turn last.
    await w.sql`UPDATE indexer.webhook SET last_turn = nextval('indexer.webhook_turn') WHERE url = 'quick'`;
    log.length = 0;
    const events = 3;
    for (let i = 0; i < events; i += 1) await w.happen(frozen());
    await sender.drain(500);
    assert.ok(log.indexOf("quick") >= 0 && log.indexOf("quick") <= BESIDE, `the quick one came at ${log.indexOf("quick")}`);
    assert.equal(log.filter((name) => name === "quick").length, events);

    // One that answers in time again is no longer slow.
    slowTakes = 0;
    await sender.drain();
    assert.deepEqual(await slowOnes(), []);
    assert.equal((await w.sql`SELECT 1 FROM indexer.webhook WHERE position < (SELECT last_seq FROM indexer.feed_state)`).length, 0, "and everybody has everything");
  } finally {
    await w.end();
  }
});

test("a turn ends by its time, and an address has one turn whether it holds one subscription or five", { skip, timeout: 60_000 }, async () => {
  const w = await world();
  try {
    const busy = Array.from({ length: 6 }, (_, i) => [`me1busy${i}`, `busy ${i}`] as const);
    const { sender, log } = await crowd(w, [...busy, ["me1last", "last"]], () => 20, 80);
    for (let i = 0; i < 20; i += 1) await w.happen(frozen());
    await sender.drain();
    const before = log.slice(0, log.indexOf("last"));
    for (const [, name] of busy) assert.ok(before.filter((other) => other === name).length < 20, `${name} was sent all it had first`);
    assert.equal(log.length, 7 * 20, "nothing is left out");

    // Five of one address and one of another, all quick: the first two turns are the two addresses', so only the other workers' first messages can come before.
    await w.sql`DELETE FROM indexer.webhook`;
    const two = await crowd(w, [...Array.from({ length: 5 }, (_, i) => ["me1five", `five ${i}`] as const), ["me1one", "one"]], () => 60, 200);
    await w.happen(frozen());
    await two.sender.drain();
    assert.ok(two.log.indexOf("one") <= BESIDE, `it came at ${two.log.indexOf("one")}`);
    assert.equal(new Set(two.log).size, 6);
  } finally {
    await w.end();
  }
});
