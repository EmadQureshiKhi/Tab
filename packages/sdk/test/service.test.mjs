/**
 * A Service that bills from its own server: `connectMeService`, the admission
 * and the recorder behind it, over the contracts' stand-in.
 *
 * The calls marked "over HTTP" go through a real `node:http` server and the
 * Express adapter; the claims are signed by the same signer an Agent uses.
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";

import { fromHex } from "@cosmjs/encoding";
import { MeKey, TabBook } from "@tabai/chain";
import { FakeMeChain } from "@tabai/chain/testing";
import { err } from "@tabai/shared";

import { connectMeService, createMeClaimSigner, createMeTabBookClient, expressTabPostPaid, honoTabPostPaid, tabError, tabPostPaid, withTabPostPaid } from "../dist/index.js";

const SERVICE = "acme.weather";
const DID = "1000000000001";
const PRICE = 1_000_000n;
const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const value = (result) => {
  assert.ok(result.ok, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
  return result.value;
};
const keyOf = (byte) => value(MeKey.fromPrivateKey(fromHex(byte.repeat(32))));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A person with one agent and a service whose operator is `operator`; every send takes `blockMs`, and only one may be on its way. */
async function world({ bookVersion = "0.6.0", limit = 20n * PRICE, cap = 40n * PRICE, blockMs = 0, ...options } = {}) {
  const chain = new FakeMeChain({ bookVersion });
  const clock = { ms: chain.time * 1000 };
  const [owner, agentKey, operator] = [keyOf("5e"), keyOf("4f"), keyOf("6a")];
  chain.fund(operator.address, "umec", 100_000_000n);
  chain.setMeId(owner.address, { did: DID, active: true, kycLevel: 2, regionId: "ken" });
  chain.registerService({
    serviceId: SERVICE,
    owner: owner.address,
    ownerDid: DID,
    operator: operator.address,
    collections: { umec: owner.address },
    prices: [{ tool: "forecast", denom: "umec", unitPrice: PRICE }, { tool: "history", denom: "umec", unitPrice: 2n * PRICE }],
  });
  chain.registerOwner({ did: DID, main: owner.address });
  chain.addAgent({ did: DID, pubkey: agentKey.pubkey, caps: { umec: cap } });
  chain.setLimit(DID, "umec", limit);
  chain.authorise(agentKey.address, SERVICE, "umec", cap);

  const sends = { most: 0, now: 0 };
  const signer = chain.signer(operator.address);
  const signing = {
    address: signer.address,
    chain,
    async executeContract(...args) {
      sends.now += 1;
      sends.most = Math.max(sends.most, sends.now);
      await wait(blockMs);
      sends.now -= 1;
      return signer.executeContract(...args);
    },
  };
  const handled = [];
  const connect = (more = {}) =>
    connectMeService({
      serviceId: SERVICE,
      network: "testnet",
      key: operator,
      contracts: { book: chain.book, registry: chain.registry },
      toolOf: (request) => {
        const url = new URL(request.url);
        const tool = url.pathname.slice(1);
        return tool === "" ? undefined : { tool, units: Number(url.searchParams.get("units") ?? 1) };
      },
      chain,
      signing,
      logger: silent,
      now: () => clock.ms,
      ...options,
      ...more,
    });
  const service = value(await connect());
  let nonce = 0n;
  const sign = (over = {}) => {
    const { key = agentKey, at = clock.ms, unitPrice = PRICE, units = 1, tool = "forecast", url = `https://acme.example/${tool}`, bind = false, ...rest } = over;
    const used = rest.nonce ?? (nonce += 1n);
    const signer402 = createMeClaimSigner({ key, chainId: "mechain_400-1", book: chain.book, nonces: { next: async () => ({ ok: true, value: used }) }, bindRequests: bind, now: () => at });
    return signer402({ agent: key.address, serviceId: SERVICE, tool, units, denom: "umec", unitPrice, method: "GET", url });
  };
  /** One call through the plugin itself. */
  const call = async (over = {}) => {
    const { headers, path = "/forecast", handler } = over;
    const signed = headers ?? { "Tab-Agent": (over.key ?? agentKey).address, ...value(await sign(over)) };
    const execution = await service.plugin.execute(new Request(`https://acme.example${path}`, { headers: signed }), () => {
      handled.push(path);
      return handler === undefined ? new Response("sunny") : handler();
    });
    const body = execution.kind === "refused" ? await execution.response.clone().json() : undefined;
    return { ...execution, status: execution.response?.status, code: body?.error.code, body };
  };
  const recorded = () => chain.tabs.get(`${DID} ${SERVICE} umec`)?.deliveries ?? [];
  return { chain, clock, owner, agentKey, operator, signing, sends, handled, connect, service, sign, call, recorded };
}

// ------------------------------------------------------------------ starting

test("a service starts only on a registration its key can bill for", async () => {
  const w = await world();
  assert.equal(w.service.operator, w.operator.address);
  assert.deepEqual([...w.service.prices], [["forecast", PRICE], ["history", 2n * PRICE]]);

  const refused = async (more) => (await w.connect(more)).error.code;
  assert.equal(await refused({ key: keyOf("7b") }), "OPERATOR_MISMATCH");
  assert.equal(await refused({ serviceId: "acme.unknown" }), "SERVICE_UNKNOWN");
  assert.equal(await refused({ serviceId: "Not An Id" }), "SERVICE_ID_INVALID");
  assert.equal(await refused({ denom: "nope" }), "DENOM_INVALID");
  assert.equal(await refused({ contracts: { book: w.chain.book, registry: w.chain.bond } }), "CONTRACTS_MISMATCH");
  assert.equal(await refused({ network: "elsewhere" }), "INVALID_INPUT");
  assert.equal(await refused({ key: { mnemonicFile: "/nowhere/operator.mnemonic" } }), "INVALID_INPUT");
  w.chain.setPrice(SERVICE, "forecast", "umec", undefined);
  w.chain.setPrice(SERVICE, "history", "umec", undefined);
  assert.equal(await refused({}), "PRICE_UNKNOWN");
});

// ------------------------------------------------------------- who is served

test("a call that will be billed is served, recorded and carries its charge headers", async () => {
  const w = await world();
  const served = await w.call();
  assert.equal(served.kind, "delivered");
  assert.equal(served.response.headers.get("Tab-Charge-Amount"), "1000000");
  assert.equal(served.response.headers.get("Tab-Open-Tab"), "1000000");
  assert.equal(w.recorded().length, 1);
});

test("a priced call without a usable claim is refused before the handler; a free route is untouched", async () => {
  const w = await world();
  const none = await w.call({ headers: {} });
  assert.deepEqual([none.status, none.code, none.body.agent], [403, "METERING_CLAIM_MISSING", undefined]);
  assert.equal((await w.call({ headers: { "Tab-Agent": w.agentKey.address } })).code, "METERING_CLAIM_MISSING");
  assert.deepEqual([(await w.call({ headers: { "Tab-Agent": "me1nope" } })).status], [400]);
  assert.deepEqual(w.handled, [], "nothing was done for any of them");
  assert.equal(w.chain.executed.length, 0, "and nothing was sent");
  const free = await w.call({ headers: {}, path: "/" });
  assert.equal(free.kind, "delivered");
  assert.equal((await free.metering).kind, "not-metered");
});

test("a claim is served once, however it is repeated", async () => {
  const w = await world({ blockMs: 10 });
  const headers = { "Tab-Agent": w.agentKey.address, ...value(await w.sign()) };
  const answers = await Promise.all([w.call({ headers }), w.call({ headers }), w.call({ headers })]);
  assert.deepEqual(answers.map((answer) => answer.kind).sort(), ["delivered", "refused", "refused"]);
  assert.equal((await w.call({ headers })).code, "NONCE_NOT_INCREASING");
  assert.equal(w.handled.length, 1);
  assert.equal(w.recorded().length, 1);

  const restarted = value(await w.connect());
  const again = await restarted.plugin.execute(new Request("https://acme.example/forecast", { headers }), () => assert.fail("served"));
  assert.equal(again.kind, "refused", "a server that has forgotten everything asks the book before it does the work");
  assert.equal(again.outcome.error.code, "NONCE_NOT_INCREASING");
});

test("old, early, forged and mispriced claims are refused before any work", async () => {
  const w = await world();
  const code = async (over) => (await w.call(over)).code;
  assert.equal(await code({ at: w.clock.ms - 61_000 }), "CLAIM_STALE", "the rest of the 300 seconds is for the work");
  assert.equal(await code({ at: w.clock.ms + 31_000 }), "CLAIM_FROM_FUTURE", "the book allows 60 ahead of a block's time, which is behind");
  assert.equal(await code({ unitPrice: 1n }), "CLAIM_SIGNATURE_INVALID");
  const stranger = keyOf("7b");
  assert.equal(await code({ headers: { "Tab-Agent": w.agentKey.address, ...value(await w.sign({ key: stranger })) } }), "CLAIM_SIGNATURE_INVALID");
  assert.equal(await code({ key: stranger }), "AGENT_UNKNOWN");
  assert.deepEqual(w.handled, []);
  assert.equal(w.chain.executed.length, 0);
  assert.equal((await w.call({ at: w.clock.ms - 60_000 })).kind, "delivered");
  assert.equal((await w.call({ at: w.clock.ms + 30_000 })).kind, "delivered");
});

test("an agent that ran out and was extended is served again at once, and refused while it was not", async () => {
  const w = await world();
  const agent = w.chain.agents.get(w.agentKey.address);
  agent.expiry = w.chain.time + 100;
  assert.equal((await w.call()).kind, "delivered");
  w.chain.advance(200);
  w.clock.ms += 200_000;
  assert.equal((await w.call()).code, "AGENT_EXPIRED");
  agent.expiry = w.chain.time + 86_400;
  assert.equal((await w.call()).kind, "delivered");
});

test("callers nobody knows cost the node a few reads at once, and never the service of an agent it does know", async () => {
  const w = await world({ limit: 100n * PRICE, cap: 100n * PRICE });
  const newcomer = keyOf("8c");
  assert.equal((await w.call({ key: newcomer })).code, "AGENT_UNKNOWN");
  assert.equal((await w.call()).kind, "delivered");
  const read = w.chain.smartQuery.bind(w.chain);
  let held = true;
  let reads = 0;
  w.chain.smartQuery = async (...query) => {
    const address = query[1].agent?.agent;
    if (address !== undefined && address !== w.agentKey.address) {
      reads += 1;
      while (held) await wait(1);
    }
    return read(...query);
  };
  const strangers = Array.from({ length: 60 }, (_, index) => keyOf((16 + index).toString(16)));
  // Each sends its call three times over.
  const flood = strangers.flatMap((key) => [0, 1, 2].map(() => w.call({ key })));
  await wait(30);
  assert.equal(reads, 20);
  assert.equal((await w.call()).kind, "delivered");
  held = false;
  const answers = await Promise.all(flood);
  const [turnedAway] = answers.filter((answer) => answer.code === "TOO_MANY_CHECKS");
  assert.deepEqual([turnedAway.status, turnedAway.body.error.retryable], [503, true]);
  assert.deepEqual(new Set(answers.map((answer) => answer.code)), new Set(["AGENT_UNKNOWN", "TOO_MANY_CHECKS"]));

  // A wrong signature for a known agent has the price read, once for all that arrive together.
  let prices = 0;
  w.chain.smartQuery = async (...query) => {
    if (query[0] === w.chain.registry) prices += 1;
    return read(...query);
  };
  const forged = await Promise.all(Array.from({ length: 50 }, () => w.call({ unitPrice: 1n })));
  assert.deepEqual([new Set(forged.map((answer) => answer.code)), prices], [new Set(["CLAIM_SIGNATURE_INVALID"]), 1]);

  // Not known a moment ago, and added since: nothing remembers the refusal.
  w.chain.addAgent({ did: DID, pubkey: newcomer.pubkey, caps: { umec: 40n * PRICE } });
  w.chain.authorise(newcomer.address, SERVICE, "umec", 40n * PRICE);
  assert.equal((await w.call({ key: newcomer })).kind, "delivered");
});

test("whatever the book would refuse for is refused first, each by its own code", async () => {
  const w = await world();
  const code = async () => {
    const { code: answer, status } = await w.call();
    return `${status} ${answer}`;
  };
  const { chain } = w;
  chain.freeze(DID);
  assert.equal(await code(), "403 OWNER_FROZEN");
  chain.freeze(DID, false);
  chain.setMeId(w.owner.address, { did: DID, active: false, kycLevel: 2, regionId: "ken" });
  assert.equal(await code(), "403 ME_ID_INACTIVE");
  chain.setMeId(w.owner.address, undefined);
  assert.equal(await code(), "403 OWNER_NO_ME_ID");
  chain.setMeId(w.owner.address, "fail");
  assert.equal(await code(), "503 ME_ID_UNREADABLE");
  chain.setMeId(w.owner.address, { did: DID, active: true, kycLevel: 2, regionId: "ken" });
  chain.services.get(SERVICE).paused = true;
  assert.equal(await code(), "503 SERVICE_PAUSED");
  delete chain.services.get(SERVICE).paused;
  chain.auths.clear();
  assert.equal(await code(), "403 AUTHORISATION_MISSING");
  chain.authorise(w.agentKey.address, SERVICE, "umec", PRICE - 1n);
  assert.equal(await code(), "403 AUTHORISATION_EXCEEDED");
  chain.authorise(w.agentKey.address, SERVICE, "umec", 40n * PRICE);
  chain.setOperator(SERVICE, w.owner.address);
  assert.equal(await code(), "503 OPERATOR_CHANGED");
  chain.setOperator(SERVICE, w.operator.address);
  chain.revokeAgent(w.agentKey.address);
  assert.equal(await code(), "403 AGENT_REVOKED");
  assert.deepEqual(w.handled, []);
  assert.equal(chain.executed.length, 0);
});

test("a chain that cannot be read refuses the call for now and serves nothing on a guess", async () => {
  const w = await world();
  w.chain.failQueries = tabError("UPSTREAM", "CHAIN_RPC", "the node is away");
  const refused = await w.call();
  assert.equal(refused.kind, "refused");
  assert.equal(refused.body.error.retryable, true);
  assert.deepEqual(w.handled, []);
  w.chain.failQueries = undefined;
  assert.equal((await w.call()).kind, "delivered");
});

test("the reads one call waits for are as few as its checks allow: its agent, then what may not be read later, then the figures", async () => {
  const w = await world();
  const { chain } = w;
  // How many reads each one had to wait for, one after another. A public node is a third of a second away.
  let over = 0;
  const asked = [];
  const timed = (name, read) => async (...query) => {
    const round = over + 1;
    asked.push(`${round} ${name(...query)}`);
    await wait(5);
    const answer = await read(...query);
    over = Math.max(over, round);
    return answer;
  };
  chain.smartQuery = timed((_, query) => Object.keys(query)[0], chain.smartQuery.bind(chain));
  chain.rawQuery = timed(() => "version", chain.rawQuery.bind(chain));
  chain.config = { ...chain.config, fetch: timed(() => "ME ID", chain.config.fetch) };
  const rounds = async (options) => {
    over = 0;
    asked.length = 0;
    const answer = await w.call(options);
    return [answer.code ?? answer.kind, asked.sort()];
  };
  const checks = ["1 nonce", "1 owner", "1 price", "2 ME ID", "2 agent", "2 authorisations", "2 headroom", "2 service", "2 tab"];
  const [first, reads] = await rounds({ bind: true });
  assert.equal(first, "delivered");
  const receipt = ["4 headroom", "4 tab"];
  assert.deepEqual(reads, ["1 agent", ...checks.map((read) => `${Number(read[0]) + 1}${read.slice(1)}`), ...receipt], "the config and the version were read when the server started");
  chain.auths.clear();
  assert.deepEqual(await rounds({ bind: true }), ["AUTHORISATION_MISSING", checks]);
  w.clock.ms += 300_000;
  chain.advance(300);
  const [, later] = await rounds({ bind: true });
  assert.deepEqual(later.slice(0, 2), ["1 config", "1 version"], "both are read again after five minutes, at once");
  assert.equal(over, 3, "and nothing else has to wait longer for them");
  assert.deepEqual(await rounds({ at: w.clock.ms - 61_000, bind: true }), ["CLAIM_STALE", []], "a stale claim costs the node nothing");
});

test("calls at once cannot spend more credit than there is, and the refusal is a 402 with every figure", async () => {
  const w = await world({ limit: 3n * PRICE, blockMs: 20 });
  const answers = await Promise.all(Array.from({ length: 6 }, () => w.call()));
  const served = answers.filter((answer) => answer.kind === "delivered");
  assert.equal(served.length, 3);
  for (const outcome of await Promise.all(served.map((answer) => answer.metering))) assert.equal(outcome.kind, "charged");
  const refused = answers.filter((answer) => answer.kind === "refused");
  for (const { status, code, response } of refused) {
    assert.deepEqual([status, code], [402, "LIMIT_EXCEEDED"]);
    assert.deepEqual(["Amount", "Asset", "Service", "Tool"].map((name) => response.headers.has(`Tab-Charge-${name}`)), [true, true, true, true]);
    assert.equal(response.headers.get("Tab-Headroom"), "0");
    assert.equal(response.headers.get("Tab-Open-Tab"), "3000000");
  }
  assert.equal(w.recorded().length, 3);
});

test("the owner's cap also holds against calls still being served", async () => {
  const w = await world({ cap: 2n * PRICE, blockMs: 20 });
  const answers = await Promise.all(Array.from({ length: 4 }, () => w.call()));
  assert.deepEqual(answers.map((answer) => answer.code ?? "served").sort(), ["CAP_EXCEEDED", "CAP_EXCEEDED", "served", "served"]);
});

test("a call that fails gives back what was held for it", async () => {
  const w = await world({ limit: PRICE });
  assert.equal((await w.call({ handler: () => new Response("no", { status: 500 }) })).status, 500);
  const thrown = await w.call({ handler: () => { throw new Error("boom"); } });
  assert.equal(thrown.kind, "handler-failed");
  assert.equal(w.recorded().length, 0);
  assert.equal((await w.call()).kind, "delivered", "the one call there is credit for is still there");
  assert.equal((await w.call()).code, "LIMIT_EXCEEDED");
});

test("prepaid credit a tab holds on tab-book 0.5.0 pays for calls first, until it is used up", async () => {
  const w = await world({ bookVersion: "0.5.0" });
  assert.equal((await w.call()).kind, "delivered");
  w.chain.tabs.get(`${DID} ${SERVICE} umec`).prepaid = 2n * PRICE;
  w.chain.setMeId(w.owner.address, { did: DID, active: true, kycLevel: 1, regionId: "ken" });
  assert.deepEqual([(await w.call()).kind, (await w.call()).kind], ["delivered", "delivered"]);
  assert.deepEqual([(await w.call()).status, w.handled.length, w.recorded().length], [402, 3, 3]);
});

test("an owner at KYC level 1 gets no credit, said as such", async () => {
  const w = await world();
  w.chain.setMeId(w.owner.address, { did: DID, active: true, kycLevel: 1, regionId: "ken" });
  const refused = await w.call();
  assert.equal(refused.status, 402);
  assert.match(refused.body.error.message, /level 1 gets no credit/);
});

test("a refusal says its fix once, and a new customer with no credit is not told to settle", async () => {
  const w = await world({ limit: 0n });
  const none = await w.call();
  assert.equal(none.status, 402);
  assert.match(none.body.error.message, /^the person has 0 umec of headroom and this call costs \d+; their credit limit is 0: credit is at most the Bonds /);
  assert.doesNotMatch(none.body.error.message, /settle/);

  w.chain.auths.delete(`${w.agentKey.address} ${SERVICE} umec`);
  const missing = (await w.call()).body.error.message;
  assert.match(missing, /never authorised .*\. To fix it: tab authorise /);
  assert.equal(missing.match(/tab authorise/g).length, 1);

  w.chain.agents.get(w.agentKey.address).services = ["tab.elsewhere"];
  const listed = (await w.call()).body.error.message;
  assert.match(listed, /only the owner can add it, in the Tab app or with `tab agent update /);
  assert.equal(listed.match(/tab agent update/g).length, 1);
});

// -------------------------------------------------------------------- prices

test("a new price is learnt from the first call after it, whichever price that call signed", async () => {
  for (const signed of [PRICE, 3n * PRICE]) {
    const w = await world();
    w.chain.setPrice(SERVICE, "forecast", "umec", 3n * PRICE);
    const told = await w.call({ unitPrice: signed });
    assert.deepEqual([told.status, told.code, told.body.requiredBaseUnits, told.body.error.retryable], [409, "PRICE_CHANGED_MID_CALL", "3000000", true]);
    const served = await w.call({ unitPrice: 3n * PRICE });
    assert.equal((await served.metering).charge.amount, 3n * PRICE);
  }
});

test("a tool with no price, or a number of units that cannot be billed, is refused and never given away", async () => {
  const w = await world();
  const unlisted = await w.call({ path: "/radar", tool: "radar" });
  assert.deepEqual([unlisted.status, unlisted.code, unlisted.body.requiredBaseUnits], [404, "PRICE_UNKNOWN", "0"]);
  for (const units of ["0", "-1", "1.5", "x", "5000000000"]) assert.equal((await w.call({ path: `/forecast?units=${units}` })).code, "PRICE_INVALID", units);
  assert.deepEqual(w.handled, []);
  w.chain.setPrice(SERVICE, "radar", "umec", PRICE);
  assert.equal((await w.call({ path: "/radar", tool: "radar" })).code, "PRICE_CHANGED_MID_CALL");
  assert.equal((await w.call({ path: "/radar", tool: "radar" })).kind, "delivered", "a price set while the server runs is picked up");
  const three = await w.call({ path: "/forecast?units=3", units: 3 });
  assert.equal((await three.metering).charge.amount, 3n * PRICE);
});

// -------------------------------------------------------------- bound claims

test("a claim bound to its request: taken by a 0.6.0 book, refused before the work by an older one", async () => {
  const now = await world();
  assert.equal((await now.call({ bind: true })).kind, "delivered");
  const old = await world({ bookVersion: "0.5.0" });
  assert.equal((await old.call({ bind: true })).code, "REQUEST_HASH_UNSUPPORTED");
  assert.deepEqual(old.handled, []);
  assert.equal((await old.call()).kind, "delivered");
});

test("with bodyOf, a claim bound to another request does not pay for this one", async () => {
  const w = await world({ bodyOf: () => undefined });
  assert.equal((await w.call({ bind: true, url: "https://acme.example/forecast?city=Lagos" })).code, "REQUEST_HASH_MISMATCH");
  assert.equal((await w.call({ bind: true, url: "https://elsewhere.example/forecast" })).kind, "delivered", "the host is not part of the binding");
});

// ----------------------------------------------------------------- recording

test("calls at once share transactions, one on its way at a time, and each gets its own answer", async () => {
  const w = await world({ limit: 100n * PRICE, cap: 100n * PRICE, blockMs: 15 });
  const answers = await Promise.all(Array.from({ length: 30 }, (_, index) => w.call(index % 3 === 0 ? { path: "/history", tool: "history", unitPrice: 2n * PRICE } : {})));
  const outcomes = await Promise.all(answers.map((answer) => answer.metering));
  assert.deepEqual(new Set(outcomes.map((outcome) => outcome.kind)), new Set(["charged"]));
  assert.equal(outcomes.filter((outcome) => outcome.charge.amount === 2n * PRICE && outcome.charge.tool === "history").length, 10);
  assert.equal(w.sends.most, 1);
  assert.ok(w.chain.executed.length <= 4, `${w.chain.executed.length} transactions for 30 calls`);
  assert.equal(w.recorded().length, 30);
});

test("two services over one operator key still send one transaction at a time", async () => {
  const w = await world({ limit: 100n * PRICE, cap: 100n * PRICE, blockMs: 15 });
  // Each has a signing client of its own, as two calls of connectMeService give them.
  const other = value(await w.connect({ signing: { ...w.signing } }));
  const run = async (plugin) => plugin.execute(new Request("https://acme.example/forecast", { headers: { "Tab-Agent": w.agentKey.address, ...value(await w.sign()) } }), () => new Response("sunny"));
  await run(w.service.plugin);
  await Promise.all([run(w.service.plugin), run(other.plugin)]);
  assert.equal(w.sends.most, 1);
});

/** The recorder on its own, fed deliveries that no admission has looked at. */
async function recorder(w, more = {}) {
  const book = new TabBook(w.chain, w.chain.book);
  const client = createMeTabBookClient({ signing: w.signing, book, now: () => w.clock.ms, ...more });
  const delivery = async (over = {}) => {
    const claimed = value(await w.sign(over));
    return {
      agent: w.agentKey.address,
      serviceId: over.serviceId ?? SERVICE,
      asset: { chainId: "mechain_400-1", denom: "umec", decimals: 8, symbol: "MEC" },
      tool: "forecast",
      units: 1,
      expectedUnitPrice: PRICE,
      claim: { issuedAt: BigInt(claimed["Tab-Claim-Issued-At"]), nonce: BigInt(claimed["Tab-Claim-Nonce"]), signature: claimed["Tab-Claim-Signature"] },
    };
  };
  return { client, delivery };
}

test("one agent's deliveries go out in the order of its nonces, so a late one is not lost", async () => {
  const w = await world({ blockMs: 10 });
  const { client, delivery } = await recorder(w);
  const [first, second, third, fourth] = [await delivery({ nonce: 1n }), await delivery({ nonce: 2n }), await delivery({ nonce: 3n }), await delivery({ nonce: 4n })];
  const answers = await Promise.all([first, fourth, third, second].map((each) => client.recordDelivery(each)));
  assert.deepEqual(answers.map((answer) => answer.ok), [true, true, true, true]);
  assert.equal(w.chain.executed.length, 1);
});

test("calls one agent makes at once are all billed, whatever order they arrive and finish in", async () => {
  const w = await world({ blockMs: 10 });
  const after = (ms) => () => wait(ms).then(() => new Response("sunny"));
  const answers = await Promise.all([
    w.call({ nonce: 4n, handler: after(0) }),
    w.call({ nonce: 2n, handler: after(60) }),
    w.call({ nonce: 3n, handler: after(5) }),
    w.call({ nonce: 1n, handler: after(30) }),
  ]);
  for (const answer of answers) assert.equal((await answer.metering).kind, "charged");
  assert.deepEqual(w.chain.executed.flatMap(({ msg }) => msg.record_deliveries.items.map((item) => item.nonce)), [1, 2, 3, 4]);
  assert.equal((await w.call({ nonce: 3n })).code, "NONCE_NOT_INCREASING");
});

test("calls at once are all billed when the node answers their reads in any order, as a real one does", async () => {
  for (const release of ["after-metering", "before-metering"]) {
    const w = await world({ release });
    const read = w.chain.smartQuery.bind(w.chain);
    let seed = 7;
    let agentReads = 0;
    w.chain.smartQuery = async (...query) => {
      if ("agent" in query[1]) agentReads += 1;
      seed = (seed * 48_271) % 2_147_483_647;
      await wait(seed % 25);
      return read(...query);
    };
    const answers = await Promise.all(Array.from({ length: 12 }, () => w.call()));
    assert.deepEqual(answers.map((answer) => answer.code ?? "served"), Array(12).fill("served"), release);
    for (const answer of answers) assert.equal((await answer.metering).kind, "charged");
    assert.equal(w.recorded().length, 12);
    assert.equal(agentReads, 13, "its key once, which gives every call its place at once, and its limits for each call");
  }
});

test("a call that is refused leaves its claim unused, so it can be sent again once the reason is gone", async () => {
  const w = await world();
  const headers = { "Tab-Agent": w.agentKey.address, ...value(await w.sign()) };
  w.chain.freeze(DID);
  assert.equal((await w.call({ headers })).code, "OWNER_FROZEN");
  w.chain.freeze(DID, false);
  assert.equal((await w.call({ headers })).kind, "delivered");
  assert.equal((await w.call({ headers })).code, "NONCE_NOT_INCREASING");
});

test("a quick call signed after a slow one does not get the slow one for nothing", async () => {
  const w = await world();
  let finish;
  const slow = w.call({ nonce: 1n, handler: () => new Promise((resolve) => (finish = () => resolve(new Response("slow")))) });
  while (finish === undefined) await wait(1);
  const quick = w.call({ nonce: 2n });
  await wait(40);
  assert.equal(w.chain.executed.length, 0, "the quick one waits");
  finish();
  assert.equal((await (await slow).metering).kind, "charged");
  assert.equal((await (await quick).metering).kind, "charged");
});

test("a call that fails stops holding up the ones signed after it", async () => {
  const w = await world();
  let fail;
  const failing = w.call({ nonce: 1n, handler: () => new Promise((_, reject) => (fail = () => reject(new Error("boom")))) });
  while (fail === undefined) await wait(1);
  const next = w.call({ nonce: 2n });
  await wait(20);
  fail();
  assert.equal((await failing).kind, "handler-failed");
  assert.equal((await (await next).metering).kind, "charged");
  assert.equal((await w.call({ nonce: 1n })).code, "NONCE_NOT_INCREASING");
});

test("no choice of dates and nonces has a dear call passed by a cheap one before it had its time", async () => {
  const w = await world({ limit: 100n * PRICE, cap: 100n * PRICE });
  /** A call whose work goes on until it is told to finish. */
  const slow = (nonce) => {
    let finish;
    let call;
    const started = new Promise((resolve) => {
      const handler = () => new Promise((answer) => ((finish = () => answer(new Response("dear"))), resolve()));
      call = w.call({ path: "/history", tool: "history", unitPrice: 2n * PRICE, nonce, handler });
    });
    return { started, call, finish: () => finish() };
  };
  // A cheap call dated so far back that its own time is up in a moment, and would take the dear ones' nonces with it.
  const first = slow(10n);
  await first.started;
  assert.equal((await w.call({ nonce: 100n, at: w.clock.ms - 239_000 })).code, "CLAIM_STALE");
  // The other way round: the cheap one is served for a while first, and dear ones with lower nonces come late.
  const high = slow(100n);
  await high.started;
  w.clock.ms += 100_000;
  w.chain.advance(100);
  assert.equal((await w.call({ nonce: 50n })).code, "NONCE_NOT_INCREASING", "it would be passed 170 seconds from now");
  assert.equal((await w.call({ nonce: 50n, at: w.clock.ms - 60_000 })).code, "NONCE_NOT_INCREASING");
  // What signs with rising nonces and times is served, whatever is under way.
  const later = slow(101n);
  const same = slow(102n);
  await Promise.all([later.started, same.started]);
  for (const each of [same, high, first, later]) each.finish();
  for (const each of [first, high, later, same]) assert.equal((await (await each.call).metering).kind, "charged");
  assert.equal(w.recorded().length, 4);
});

test("a delivery in line goes when its time is up, also when the call before it came after it was handed over", async () => {
  const w = await world();
  const { client, delivery } = await recorder(w, { gatherMs: 20 });
  const [late, answered] = [await delivery({ nonce: 1n }), await delivery({ nonce: 2n })];
  const now = w.clock.ms / 1000;
  value(client.expect({ agent: late.agent, serviceId: SERVICE, nonce: 2n }, { recordBy: now + 0.1, finishBy: now + 0.05 }));
  const recording = client.recordDelivery(answered);
  value(client.expect({ agent: late.agent, serviceId: SERVICE, nonce: 1n }, { recordBy: now + 0.15, finishBy: now + 0.1 }));
  assert.equal(await Promise.race([recording.then((answer) => answer.ok), wait(1_000).then(() => "still in line")]), true);
});

test("a delivery waits no longer than its own claim lasts, and what was passed is refused without a transaction", async () => {
  const w = await world();
  const { client, delivery } = await recorder(w);
  const [slow, quick] = [await delivery({ nonce: 1n }), await delivery({ nonce: 2n })];
  const times = { recordBy: w.clock.ms / 1000 + 0.05, finishBy: w.clock.ms / 1000 };
  const first = value(client.expect({ agent: slow.agent, serviceId: SERVICE, nonce: 1n }, times));
  value(client.expect({ agent: slow.agent, serviceId: SERVICE, nonce: 2n }, times));
  const started = performance.now();
  assert.equal((await client.recordDelivery(quick)).ok, true);
  assert.ok(performance.now() - started >= 45);
  const passed = await client.recordDelivery(slow);
  assert.deepEqual([passed.error.code, passed.error.details.disposition], ["DELIVERY_OUT_OF_ORDER", "refuse-request"]);
  first.done();
  assert.equal(w.chain.executed.length, 1);
});

test("one delivery the contract refuses the whole message for does not cost the others", async () => {
  const w = await world({ blockMs: 5 });
  w.chain.registerService({ serviceId: "acme.other", owner: w.owner.address, ownerDid: DID, operator: w.owner.address, collections: { umec: w.owner.address }, prices: [{ tool: "forecast", denom: "umec", unitPrice: PRICE }] });
  const { client, delivery } = await recorder(w);
  const good = [];
  for (let count = 0; count < 5; count += 1) good.push(await delivery());
  const foreign = await delivery({ serviceId: "acme.other" });
  const answers = await Promise.all([good[0], good[1], good[2], foreign, good[3], good[4]].map((each) => client.recordDelivery(each)));
  assert.deepEqual(answers.map((answer) => answer.ok), [true, true, true, false, true, true]);
  assert.equal(client.failing(), false, "one bad delivery is not a recorder that is failing");
  assert.equal(w.recorded().length, 5);
});

test("while nothing can be recorded, calls are refused instead of given away; the next minute tries again", async () => {
  const w = await world();
  const away = err(tabError("CHAIN", "CHAIN_INSUFFICIENT_FUNDS", "nothing left for fees")).error;
  w.chain.failNextExecute = away;
  const lost = await w.call();
  assert.equal(lost.kind, "delivered", "the call already served is not taken back");
  assert.equal((await lost.metering).kind, "failed");
  const refused = await w.call();
  assert.deepEqual([refused.status, refused.code], [503, "RECORDING_FAILING"]);
  w.clock.ms += 60_000;
  w.chain.advance(60);
  assert.equal((await w.call()).kind, "delivered");
  assert.equal((await w.call()).kind, "delivered");
});

test("before-metering answers at once, gathers what follows into one transaction, and drains on the way out", async () => {
  const w = await world({ release: "before-metering", gatherMs: 30 });
  const started = Date.now();
  for (let count = 0; count < 5; count += 1) assert.equal((await w.call()).kind, "delivered");
  assert.ok(Date.now() - started < 30 || w.chain.executed.length === 0, "no response waited for the chain");
  await w.service.drained();
  assert.equal(w.recorded().length, 5);
  assert.equal(w.chain.executed.length, 1);
});

test("draining also waits for a delivery that is not in line yet", async () => {
  const w = await world();
  const { client, delivery } = await recorder(w, { versions: { capabilities: () => wait(20).then(() => new TabBook(w.chain, w.chain.book).capabilities()) } });
  const bound = value(await w.sign({ bind: true }));
  const one = await delivery();
  void client.recordDelivery({ ...one, claim: { issuedAt: BigInt(bound["Tab-Claim-Issued-At"]), nonce: BigInt(bound["Tab-Claim-Nonce"]), signature: bound["Tab-Claim-Signature"], requestHash: bound["Tab-Claim-Request-Hash"] } });
  await client.drained();
  assert.equal(w.recorded().length, 1);
});

// ------------------------------------------------------------------ adapters

test("over HTTP: a server takes a signed call, refuses a repeated one and a stranger, and never touches a free route", async (t) => {
  const w = await world({ limit: 2n * PRICE });
  const billed = expressTabPostPaid(w.service.plugin, { logger: silent });
  let runs = 0;
  const server = createServer((request, response) =>
    billed(request, response, () => {
      runs += 1;
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => response.end(`sunny ${Buffer.concat(chunks)}`));
    }),
  );
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const at = `http://127.0.0.1:${server.address().port}`;
  const headers = { "Tab-Agent": w.agentKey.address, ...value(await w.sign()) };
  const served = await fetch(`${at}/forecast`, { method: "POST", body: "Nairobi", headers });
  assert.deepEqual([served.status, await served.text(), served.headers.get("Tab-Charge-Amount")], [200, "sunny Nairobi", "1000000"]);
  assert.equal((await fetch(`${at}/forecast`, { headers })).status, 403);
  assert.equal((await fetch(`${at}/forecast`)).status, 403);
  assert.equal(runs, 1);
  assert.equal(await (await fetch(at)).text(), "sunny ");
  await fetch(`${at}/forecast`, { headers: { "Tab-Agent": w.agentKey.address, ...value(await w.sign()) } }).then((answer) => answer.text());
  const spent = await fetch(`${at}/forecast`, { headers: { "Tab-Agent": w.agentKey.address, ...value(await w.sign()) } });
  assert.deepEqual([spent.status, spent.headers.get("Tab-Headroom"), (await spent.json()).error.code], [402, "0", "LIMIT_EXCEEDED"]);
});

/** The service's plugin behind a real server; `call` signs a request, and `on` is told each part of the answer as it comes. */
async function serve(t, w, handler) {
  const billed = expressTabPostPaid(w.service.plugin, { logger: silent });
  const server = createServer((request, response) => billed(request, response, () => handler(response)));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const at = `http://127.0.0.1:${server.address().port}/forecast`;
  return async (init = {}) => fetch(at, { headers: { "Tab-Agent": w.agentKey.address, ...value(await w.sign()) }, ...init });
}
const until = async (what, met) => {
  for (let tries = 0; !met(); tries += 1) {
    assert.ok(tries < 400, `${what} never happened`);
    await wait(5);
  }
};

test("over HTTP: hanging up frees nothing while the handler works, and what it then answers is recorded", async (t) => {
  for (const release of ["after-metering", "before-metering"]) {
    const w = await world({ limit: 2n * PRICE, release });
    const working = [];
    const call = await serve(t, w, (response) => working.push(response));
    const gone = new AbortController();
    const hung = call({ signal: gone.signal }).catch(() => "gone");
    await until("the first handler's start", () => working.length === 1);
    gone.abort();
    assert.equal(await hung, "gone");
    await until("the server hearing of it", () => working[0].destroyed);
    const second = call();
    await until("the second handler's start", () => working.length === 2);
    assert.equal((await call()).status, 402, "both are held for, though one caller has left");
    working[0].write("sun");
    working[0].end("ny");
    await until("the recording of the first", () => w.recorded().length === 1);
    working[1].end("sunny");
    assert.equal(await (await second).text(), "sunny");
    await until("the recording of the second", () => w.recorded().length === 2);
  }
});

test("over HTTP: a call left by its caller holds up no later one, and is held for only while it can be recorded", async (t) => {
  const w = await world({ limit: 2n * PRICE });
  const working = [];
  const call = await serve(t, w, (response) => {
    working.push(response);
    if (working.length > 1) response.end("sunny");
  });
  const gone = new AbortController();
  const hung = call({ signal: gone.signal }).catch(() => "gone");
  await until("the first handler's start", () => working.length === 1);
  gone.abort();
  await hung;
  await until("the server hearing of it", () => working[0].destroyed);
  assert.equal((await call()).status, 200, "not after the 270 seconds the first one has");
  assert.equal((await call()).status, 402);
  w.chain.setLimit(DID, "umec", 3n * PRICE);
  assert.equal((await call()).status, 200);
  assert.equal((await call()).status, 402, "the first one's handler never ended");
  w.clock.ms += 361_000;
  w.chain.advance(361);
  assert.equal((await call()).status, 200);
});

test("over HTTP: under before-metering a call is billed once its answer has started, however much of it is read", async (t) => {
  const w = await world({ release: "before-metering" });
  const working = [];
  const call = await serve(t, w, (response) => {
    working.push(response);
    response.write("the first nine parts");
  });
  const gone = new AbortController();
  const answer = await call({ signal: gone.signal });
  const { value: part } = await answer.body.getReader().read();
  assert.equal(Buffer.from(part).toString(), "the first nine parts");
  gone.abort();
  await until("the recording", () => w.recorded().length === 1);
  await until("the server hearing of it", () => working[0].destroyed);
  working[0].end("the last");
  await w.service.drained();
  assert.equal(w.recorded().length, 1, "and once");
});

test("over HTTP: a caller that left while its call was being checked has no work done for it, and nothing held", async (t) => {
  for (const release of ["after-metering", "before-metering"]) {
    const w = await world({ limit: PRICE, release });
    let runs = 0;
    const call = await serve(t, w, (response) => {
      runs += 1;
      response.end("sunny");
    });
    const read = w.chain.smartQuery.bind(w.chain);
    let asked = false;
    let held = true;
    w.chain.smartQuery = async (...query) => {
      asked = true;
      while (held) await wait(1);
      return read(...query);
    };
    const gone = new AbortController();
    const hung = call({ signal: gone.signal }).catch(() => "gone");
    await until("the check", () => asked);
    gone.abort();
    await hung;
    await wait(50);
    held = false;
    let answer = await call();
    for (let tries = 0; answer.status === 402 && tries < 20; tries += 1) {
      await wait(5);
      answer = await call();
    }
    assert.equal(answer.status, 200, release);
    assert.equal(runs, 1);
  }
});

test("under before-metering a delivery the book refuses is reported, because its caller has the answer", async () => {
  const told = [];
  const w = await world({ release: "before-metering", onMeteringFailed: ({ error, agent, quote }) => told.push([error.code, agent, quote.tool]) });
  // Blocks that are far behind the clock: what is signed now is from their future.
  w.clock.ms += 90_000;
  const served = await w.call();
  assert.equal(served.kind, "delivered");
  assert.equal((await served.metering).kind, "failed");
  assert.deepEqual(told, [["CLAIM_FROM_FUTURE", w.agentKey.address, "forecast"]]);
});

test("hono and next: a caller that left while its call was being checked has no work done for it, and nothing held", async () => {
  const w = await world({ limit: PRICE });
  const gone = new AbortController();
  const request = new Request("https://acme.example/forecast", { headers: { "Tab-Agent": w.agentKey.address, ...value(await w.sign()) }, signal: gone.signal });
  const context = { req: { raw: request }, res: undefined };
  const hono = honoTabPostPaid(w.service.plugin)(context, () => assert.fail("served"));
  gone.abort();
  await hono;
  assert.equal(context.res.status, 503);
  const other = new Request("https://acme.example/forecast", { headers: { "Tab-Agent": w.agentKey.address, ...value(await w.sign()) }, signal: gone.signal });
  assert.equal((await withTabPostPaid(w.service.plugin, () => assert.fail("served"))(other)).status, 503);
  assert.equal((await w.call()).kind, "delivered");
});

test("hono and next: a refused call never reaches the handler", async () => {
  const w = await world();
  let runs = 0;
  const context = { req: { raw: new Request("https://acme.example/forecast") }, res: undefined };
  const answered = await honoTabPostPaid(w.service.plugin)(context, async () => {
    runs += 1;
    context.res = new Response("sunny");
  });
  assert.equal((answered ?? context.res).status, 403);
  const route = withTabPostPaid(w.service.plugin, () => {
    runs += 1;
    return new Response("sunny");
  });
  assert.equal((await route(new Request("https://acme.example/forecast"))).status, 403);
  assert.equal(runs, 0);
});

// ---------------------------------------------------------- the plugin itself

test("an admission that throws refuses the call; a plugin without one has no admit and serves as before", async () => {
  const asset = { chainId: "mechain_400-1", denom: "umec", decimals: 8, symbol: "MEC" };
  const base = { serviceId: SERVICE, asset, priceOf: () => ({ tool: "forecast", units: 1, unitPrice: 1n }), tabBook: {}, logger: silent };
  const w = await world();
  const headers = { "Tab-Agent": w.agentKey.address, ...value(await w.sign()) };
  const broken = tabPostPaid({ ...base, admission: { admit: () => { throw new Error("boom"); } } });
  const refused = await broken.execute(new Request("https://acme.example/forecast", { headers }), () => assert.fail("served"));
  assert.equal(refused.outcome.error.code, "ADMISSION_FAILED");
  assert.equal(tabPostPaid(base).admit, undefined);
  const plain = await tabPostPaid(base).execute(new Request("https://acme.example/forecast"), () => new Response("sunny"));
  assert.equal(plain.kind, "delivered");
});
