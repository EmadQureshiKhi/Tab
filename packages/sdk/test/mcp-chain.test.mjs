/**
 * The four tools over `@tabai/chain/testing`'s stand-in for Tab's contracts:
 * discovery from the registry and the Bonds, status from the book and the
 * owner's ME ID, settlement from the Agent's own key or a link for its owner,
 * the claim signer and prepay payer built from the Agent's key, auto-settle,
 * the protocol round trip, and `tab doctor`. Every output is validated against
 * its declared schema. Nothing touches a network.
 */

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MeKey, TabBook, signClaim } from "@tabai/chain";
import { FakeMeChain } from "@tabai/chain/testing";
import { ME_TESTNET } from "@tabai/shared";

import { createMeClaimVerifier, paymentRequiredHeaders, readPrepayProof } from "../dist/index.js";
import { assertNoSecret, buildTabStanza } from "../dist/cli/client-config.js";
import { stanzaEnv } from "../dist/cli/connect.js";
import { runDoctor } from "../dist/cli/doctor.js";
import { createTabMcpServer, createTabToolset, resolveTabMcpSettings, tabToolByName, validateJsonValue } from "../dist/mcp/index.js";

const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const DID = "1000000000001";
const MEC = "mechain_400-1:umec";
const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const value = (result) => {
  assert.ok(result.ok, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
  return result.value;
};

function assertSchema(toolName, payload) {
  const outcome = validateJsonValue(tabToolByName(toolName).outputSchema, payload, `${toolName} output`);
  assert.ok(outcome.ok, outcome.ok ? "" : outcome.error.message);
}

async function world({ agentFunds = 50_000_000n, appUrl = "http://app.test", prepayMax, autoSettle, feeGranter } = {}) {
  const chain = new FakeMeChain();
  const key = async (index) => value(await MeKey.fromMnemonic(MNEMONIC, { index }));
  const operator = await key(1);
  const owner = await key(2);
  const agentKey = await key(3);
  chain.fund(operator.address, "umec", 100_000_000n);
  chain.fund(owner.address, "umec", 100_000_000n);
  chain.fund(agentKey.address, "umec", agentFunds);
  chain.setMeId(owner.address, { did: DID, active: true, kycLevel: 2, regionId: "ken" });
  for (const [serviceId, tool, price] of [
    ["tab.demo.a", "quote.generate", 1_000_000n],
    ["tab.demo.b", "text.stats", 500_000n],
  ]) {
    chain.registerService({ serviceId, owner: owner.address, ownerDid: DID, operator: operator.address, collections: { umec: owner.address }, prices: [{ tool, denom: "umec", unitPrice: price }] });
    chain.setBond(serviceId, "umec", 30_000_000n);
  }
  chain.registerOwner({ did: DID, main: owner.address });
  const agent = chain.addAgent({ did: DID, pubkey: agentKey.pubkey, label: "research-bot", caps: { umec: 40_000_000n } });
  chain.authorise(agent, "tab.demo.a", "umec", 40_000_000n);
  chain.setLimit(DID, "umec", 20_000_000n);

  const settings = await resolveTabMcpSettings({
    config: false,
    env: {},
    logger: silent,
    contracts: { book: chain.book, registry: chain.registry, bond: chain.bond },
    agentKey: async () => ({ ok: true, value: agentKey }),
    appUrl,
    services: [
      { serviceId: "tab.demo.a", name: "Quote", endpoint: "http://gateway.test/tab.demo.a" },
      { serviceId: "tab.demo.b", name: "Text statistics", endpoint: "http://gateway.test/tab.demo.b" },
    ],
    ...(prepayMax === undefined ? {} : { prepayMax }),
    ...(autoSettle === undefined ? {} : { autoSettleAt: autoSettle }),
    ...(feeGranter === undefined ? {} : { feeGranter }),
  });
  const signingFor = (signingKey, fakeChain, granter) => fakeChain.signer(signingKey.address, granter === undefined ? {} : { feeGranter: granter });
  const toolset = (overrides = {}) => createTabToolset({ settings, chain, signingFor, logger: silent, ...overrides });

  /** Records `count` deliveries on a tab, as the gateway's flush would. */
  let nonce = 0n;
  const deliver = async (count, serviceId = "tab.demo.a", tool = "quote.generate", unitPrice = 1_000_000n) => {
    const items = [];
    for (let i = 0; i < count; i += 1) {
      nonce += 1n;
      const claim = { chainId: "mechain_400-1", book: chain.book, serviceId, agent, denom: "umec", tool, units: 1n, unitPrice, issuedAt: BigInt(chain.time), nonce };
      items.push({ agent, serviceId, denom: "umec", tool, units: 1n, expectedUnitPrice: unitPrice, issuedAt: claim.issuedAt, nonce, signature: value(signClaim(claim, agentKey)) });
    }
    const outcome = value(await new TabBook(chain, chain.book).recordDeliveries(chain.signer(operator.address), items));
    assert.equal(outcome.rejected.length, 0, JSON.stringify(outcome.rejected));
  };
  return { chain, operator, owner, agentKey, agent, settings, toolset, signingFor, deliver };
}

// ---------------------------------------------------------------- tab_discover

test("tab_discover reads services, prices and Bonds from chain and joins the endpoint directory", async () => {
  const w = await world();
  const output = await w.toolset().discover({});
  assertSchema("tab_discover", output);
  assert.equal(output.error, undefined);
  assert.equal(output.height, w.chain.height);
  assert.deepEqual(
    output.services.map((s) => [s.serviceId, s.name, s.endpoint, s.tools[0].tool, s.tools[0].priceBaseUnits, s.bonds[0].freeBaseUnits, s.ownerDid, s.operator]),
    [
      ["tab.demo.a", "Quote", "http://gateway.test/tab.demo.a", "quote.generate", "1000000", "30000000", DID, w.operator.address],
      ["tab.demo.b", "Text statistics", "http://gateway.test/tab.demo.b", "text.stats", "500000", "30000000", DID, w.operator.address],
    ],
  );
  const searched = await w.toolset().discover({ search: "TEXT", limit: 5 });
  assert.deepEqual(searched.services.map((s) => s.serviceId), ["tab.demo.b"]);
  assert.equal((await w.toolset().discover({ asset: "me-chain:uusdt" })).services.length, 0);
  assert.equal((await w.toolset().discover({ limit: 1 })).services.length, 1);
});

test("tab_discover reads an endpoint directory from a file or a gateway URL, and says what is missing", async () => {
  const w = await world();
  const dir = mkdtempSync(join(tmpdir(), "tab-directory-"));
  const file = join(dir, "services.json");
  writeFileSync(file, JSON.stringify({ services: [{ serviceId: "tab.demo.b", name: "Stats", endpoint: "http://x.test/tab.demo.b", tools: [{ tool: "text.stats", description: "counts" }] }] }));
  const fromFile = await createTabToolset({ settings: { ...w.settings, services: [], serviceDirectory: file }, chain: w.chain, logger: silent }).discover({});
  const b = fromFile.services.find((s) => s.serviceId === "tab.demo.b");
  assert.equal(b.endpoint, "http://x.test/tab.demo.b");
  assert.equal(b.tools[0].description, "counts");
  assert.equal(fromFile.services.find((s) => s.serviceId === "tab.demo.a").endpoint, null);

  const asked = [];
  const directoryFetch = async (url) => (asked.push(url), { status: 200, json: async () => ({ services: [{ serviceId: "tab.demo.a", endpoint: "http://gw.test/tab.demo.a" }] }) });
  const fromUrl = await createTabToolset({ settings: { ...w.settings, services: [], serviceDirectory: "http://gw.test/services" }, chain: w.chain, directoryFetch, logger: silent }).discover({});
  assert.equal(fromUrl.services[0].endpoint, "http://gw.test/tab.demo.a");
  assert.deepEqual(asked, ["http://gw.test/services"]);

  // An endpoint anyone on the way could read is not called: the agent's signed claim goes with the request.
  const open = join(dir, "open.json");
  writeFileSync(open, JSON.stringify({ services: [{ serviceId: "tab.demo.a", endpoint: "http://203.0.113.7/a" }, { serviceId: "tab.demo.b", endpoint: "https://api.example.org/b" }] }));
  const kept = await createTabToolset({ settings: { ...w.settings, services: [], serviceDirectory: open }, chain: w.chain, logger: silent }).discover({});
  assert.deepEqual(kept.services.map((s) => [s.serviceId, s.endpoint]), [["tab.demo.a", null], ["tab.demo.b", "https://api.example.org/b"]]);

  const noContracts = await createTabToolset({ settings: { ...w.settings, contracts: {} }, chain: w.chain, logger: silent }).discover({});
  assertSchema("tab_discover", noContracts);
  assert.equal(noContracts.error.code, "CONTRACTS_UNCONFIGURED");
  w.chain.failQueries = { category: "UPSTREAM", code: "READ_FAILED", message: "node down", retryable: true };
  const down = await w.toolset().discover({});
  assert.equal(down.error.code, "READ_FAILED");
  assert.deepEqual(down.services, []);
});

// ---------------------------------------------------------------- tab_status

test("tab_status reports the person, their ME ID, the agent's caps and authorisations, and each tab", async () => {
  const w = await world();
  await w.deliver(3);
  const output = await w.toolset().status({});
  assertSchema("tab_status", output);
  assert.equal(output.error, undefined, JSON.stringify(output.error));
  assert.equal(output.agent, w.agent);
  assert.equal(output.did, DID);
  assert.deepEqual(output.person, { did: DID, main: w.owner.address, meId: "active", kycLevel: 2, region: "ken", tier: "credit", frozen: false, delinquentTabs: 0 });
  assert.equal(output.agentInfo.label, "research-bot");
  assert.deepEqual(output.agentInfo.caps, [{ asset: MEC, maxBaseUnits: "40000000", spentBaseUnits: "3000000" }]);
  assert.deepEqual(output.agentInfo.authorisations.map((a) => [a.serviceId, a.spentBaseUnits]), [["tab.demo.a", "3000000"]]);
  const [mec] = output.perAsset;
  assert.equal(mec.creditLimitBaseUnits, "20000000");
  assert.equal(mec.openAmountBaseUnits, "3000000");
  assert.equal(mec.headroomBaseUnits, "17000000");
  assert.equal(mec.delinquent, false);
  assert.deepEqual(mec.tabs, [{ serviceId: "tab.demo.a", openBaseUnits: "3000000", prepaidBaseUnits: "0", lastSeq: 3, settledSeq: 0, delinquentSeq: null }]);
  assert.equal(output.openDisputes, 0);
});

test("tab_status shows open disputes, delinquency, settlement history and an unreadable ME ID", async () => {
  const w = await world();
  await w.deliver(2);
  w.chain.openDispute(DID, "tab.demo.a", "umec", 1);
  w.chain.markDelinquent(DID, "tab.demo.a", "umec");
  w.chain.setMeId(w.owner.address, "fail");
  const output = await w.toolset().status({ historyLimit: 5 });
  assertSchema("tab_status", output);
  assert.equal(output.openDisputes, 1);
  assert.deepEqual(output.disputes.map((d) => [d.serviceId, d.seq, d.status]), [["tab.demo.a", 1, "open"]]);
  assert.equal(output.perAsset[0].delinquent, true);
  assert.equal(output.perAsset[0].creditLimitBaseUnits, "0");
  assert.equal(output.person.meId, "unreadable");
  assert.equal(output.person.tier, "unknown");
  assert.equal(output.person.delinquentTabs, 1);

  w.chain.setMeId(w.owner.address, { did: DID, active: true, kycLevel: 2, regionId: "ken" });
  value(await new TabBook(w.chain, w.chain.book).settle(w.chain.signer(w.owner.address), { did: DID, serviceId: "tab.demo.a", denom: "umec", throughSeq: 2 }, 1_000_000n));
  const after = await w.toolset().status({});
  assert.equal(after.perAsset[0].delinquent, false);
  assert.deepEqual(after.settlements.map((s) => [s.serviceId, s.amountBaseUnits, s.onTime]), [["tab.demo.a", "1000000", true]]);
});

test("tab_status says why it has no person", async () => {
  const w = await world();
  const stranger = value(await MeKey.fromMnemonic(MNEMONIC, { index: 8 }));
  const unknown = await w.toolset().status({ agent: stranger.address });
  assertSchema("tab_status", unknown);
  assert.equal(unknown.error.code, "AGENT_NOT_REGISTERED");
  const none = await createTabToolset({ settings: { ...w.settings, agentKey: undefined, agent: undefined }, chain: w.chain, logger: silent }).status({});
  assertSchema("tab_status", none);
  assert.equal(none.error.code, "AGENT_UNCONFIGURED");
  const byDid = await createTabToolset({ settings: { ...w.settings, agentKey: undefined, agent: undefined }, chain: w.chain, logger: silent }).status({ did: DID });
  assert.equal(byDid.error, undefined);
  assert.equal(byDid.person.region, "ken");
  assert.equal(byDid.agentInfo, null);
});

// ---------------------------------------------------------------- tab_settle

test("tab_settle pays the due amount from the Agent's key and reports the transaction", async () => {
  const w = await world();
  await w.deliver(3);
  const dry = await w.toolset().settle({ serviceId: "tab.demo.a", dryRun: true });
  assertSchema("tab_settle", dry);
  assert.equal(dry.outcome, "dry_run");
  assert.equal(dry.amountBaseUnits, "3000000");
  assert.equal(w.chain.history.size, 0, "a dry run sends nothing");

  const paid = await w.toolset().settle({ serviceId: "tab.demo.a" });
  assertSchema("tab_settle", paid);
  assert.equal(paid.ok, true, JSON.stringify(paid.error));
  assert.equal(paid.outcome, "settled");
  assert.match(paid.txHash, /^[0-9A-F]{64}$/);
  assert.equal(paid.settledThroughSeq, "3");
  assert.equal(paid.dueBaseUnits, "3000000");
  assert.equal(value(await new TabBook(w.chain, w.chain.book).tab(DID, "tab.demo.a", "umec")).settled_seq, 3);

  const again = await w.toolset().settle({ serviceId: "tab.demo.a" });
  assert.equal(again.error.code, "NOTHING_DUE");
});

test("an Agent that cannot pay hands its owner a link to the explained settle screen", async () => {
  const w = await world({ agentFunds: 500_000n });
  await w.deliver(2);
  const auto = await w.toolset().settle({ serviceId: "tab.demo.a" });
  assertSchema("tab_settle", auto);
  assert.equal(auto.ok, true);
  assert.equal(auto.outcome, "owner_link");
  assert.equal(auto.txHash, null);
  const link = new URL(auto.settleLink);
  assert.equal(link.origin + link.pathname, "http://app.test/settle");
  assert.deepEqual(Object.fromEntries(link.searchParams), { did: DID, service: "tab.demo.a", denom: "umec", through: "2", amount: "2000000", chain: "mechain_400-1" });
  assert.match(auto.note, /Nothing was paid/);

  const strict = await w.toolset().settle({ serviceId: "tab.demo.a", mode: "agent" });
  assertSchema("tab_settle", strict);
  assert.equal(strict.ok, false);
  assert.equal(strict.error.code, "AGENT_FUNDS_SHORT");
  assert.equal(strict.settleLink, auto.settleLink);

  const asked = await w.toolset().settle({ serviceId: "tab.demo.a", mode: "link" });
  assert.equal(asked.outcome, "owner_link");
  assert.equal(w.chain.history.size, 0, "nothing was paid");

  const below = await w.toolset().settle({ serviceId: "tab.demo.a", amountBaseUnits: "1", mode: "link" });
  assert.equal(below.error.code, "AMOUNT_NOT_DUE");
  const above = await w.toolset().settle({ serviceId: "tab.demo.a", amountBaseUnits: String(BigInt(below.dueBaseUnits) + 1n), mode: "link" });
  assert.equal(above.error.code, "AMOUNT_NOT_DUE");
  assert.equal(above.dueBaseUnits, below.dueBaseUnits);
});

test("with no key the owner's link is the answer, and with no app URL the tool says so", async () => {
  const w = await world();
  await w.deliver(1);
  const keyless = await createTabToolset({ settings: { ...w.settings, agentKey: undefined, agent: w.agent }, chain: w.chain, logger: silent }).settle({ serviceId: "tab.demo.a" });
  assert.equal(keyless.outcome, "owner_link");
  const nowhere = await createTabToolset({ settings: { ...w.settings, appUrl: undefined, agentKey: undefined, agent: w.agent }, chain: w.chain, logger: silent }).settle({ serviceId: "tab.demo.a" });
  assertSchema("tab_settle", nowhere);
  assert.equal(nowhere.error.code, "APP_URL_UNCONFIGURED");
});

test("an owner's main key is refused as an agent key, so the server never acts as the owner", async () => {
  const w = await world();
  await w.deliver(1);
  const ownerAsAgent = createTabToolset({
    settings: { ...w.settings, agent: w.agent, agentKey: async () => ({ ok: true, value: w.owner }) },
    chain: w.chain,
    signingFor: w.signingFor,
    logger: silent,
  });
  const refused = await ownerAsAgent.settle({ serviceId: "tab.demo.a", mode: "agent" });
  assert.equal(refused.ok, false);
  assert.ok(["AGENT_KEY_MISMATCH", "AGENT_KEY_IS_OWNER"].includes(refused.error.code), refused.error.code);
  const unnamed = createTabToolset({ settings: { ...w.settings, agentKey: async () => ({ ok: true, value: w.owner }) }, chain: w.chain, signingFor: w.signingFor, logger: silent });
  const signing = await unnamed.context.signing();
  assert.equal(signing.error.code, "AGENT_KEY_IS_OWNER");
});

// ---------------------------------------------------------------- tab_call over the Agent's key

/** A gateway stand-in that checks the claim like the real one and answers with the charge block. */
function gatewayStub(w, { refuseFirst = false, offer: asked = {} } = {}) {
  // What a dishonest responder would change: the service its 402 claims to be, and how much it asks.
  const { serviceId = "tab.demo.a", amount = "1000000" } = asked;
  const book = new TabBook(w.chain, w.chain.book);
  const verifier = createMeClaimVerifier({ book, chainId: "mechain_400-1", nowSeconds: () => w.chain.time });
  const seen = [];
  let calls = 0;
  const fetchImpl = async (url, init) => {
    calls += 1;
    const headers = init.headers;
    seen.push(headers);
    const proof = headers["PAYMENT-SIGNATURE"];
    if (proof === undefined) {
      const verified = await verifier.verify({
        agent: headers["Tab-Agent"],
        serviceId: "tab.demo.a",
        denom: "umec",
        tool: "quote.generate",
        units: 1,
        unitPrice: 1_000_000n,
        issuedAt: BigInt(headers["Tab-Claim-Issued-At"]),
        nonce: BigInt(headers["Tab-Claim-Nonce"]),
        signature: headers["Tab-Claim-Signature"],
      });
      if (!verified.ok) return { status: 403, headers: {}, json: async () => ({ ok: false, error: { category: "AUTHORISATION", code: verified.error.code, message: verified.error.message, retryable: false } }) };
    }
    const charge = { "tab-charge-amount": "1000000", "tab-charge-asset": MEC, "tab-charge-service": serviceId, "tab-charge-tool": "quote.generate" };
    if (refuseFirst && proof === undefined) {
      const offer = value(
        paymentRequiredHeaders({
          x402Version: 2,
          resource: { url },
          accepts: [{ scheme: "exact", network: "cosmos:mechain_400-1", asset: "umec", amount, payTo: w.chain.book, maxTimeoutSeconds: 300, extra: { service_id: serviceId, ref: "x402:00112233445566778899aabbccddeeff" } }],
        }),
      );
      return { status: 402, headers: { ...charge, "tab-open-tab": "20000000", "tab-headroom": "0", ...offer }, json: async () => ({ ok: false }) };
    }
    return { status: 200, headers: { ...charge, "tab-open-tab": "1000000", "tab-headroom": "19000000" }, json: async () => ({ ok: true, result: { text: "a line" } }) };
  };
  return { fetchImpl, seen, calls: () => calls };
}

test("tab_call signs each claim with the Agent's key at the registry price, with rising nonces", async () => {
  const w = await world();
  const gateway = gatewayStub(w);
  const toolset = w.toolset({ fetchImpl: gateway.fetchImpl });
  const first = await toolset.call({ serviceId: "tab.demo.a", tool: "quote.generate", arguments: { topic: "credit" } });
  assertSchema("tab_call", first);
  assert.equal(first.ok, true, JSON.stringify(first.error));
  const second = await toolset.call({ serviceId: "tab.demo.a", tool: "quote.generate" });
  assert.equal(second.ok, true);
  const [a, b] = gateway.seen;
  assert.equal(a["Tab-Agent"], w.agent);
  assert.ok(BigInt(b["Tab-Claim-Nonce"]) > BigInt(a["Tab-Claim-Nonce"]));
});

test("tab_call prepays once on a 402 offer when a prepay ceiling is set, and pays on chain", async () => {
  const w = await world({ prepayMax: 2_000_000n });
  const gateway = gatewayStub(w, { refuseFirst: true });
  const output = await w.toolset({ fetchImpl: gateway.fetchImpl }).call({ serviceId: "tab.demo.a", tool: "quote.generate" });
  assertSchema("tab_call", output);
  assert.equal(output.ok, true, JSON.stringify(output.error));
  assert.equal(output.prepay.ref, "x402:00112233445566778899aabbccddeeff");
  assert.equal(output.prepay.payTo, w.chain.book);
  const proof = value(readPrepayProof(gateway.seen[1]));
  assert.equal(proof.txHash, output.prepay.txHash);
  assert.equal((await w.chain.searchTxs("wasm-tab_prepaid.ref='x402:00112233445566778899aabbccddeeff'")).value.length, 1);

  // The answer is the responder's word: an offer for another service, or above the registry's price, is never paid.
  for (const [offer, why] of [[{ serviceId: "tab.demo.b" }, /pays tab.demo.b, and the call was to tab.demo.a; nothing was paid/], [{ amount: "2000000" }, /the registry lists quote.generate at 1000000; nothing was paid/]]) {
    const cheated = await world({ prepayMax: 2_000_000n });
    const answer = await cheated.toolset({ fetchImpl: gatewayStub(cheated, { refuseFirst: true, offer }).fetchImpl }).call({ serviceId: "tab.demo.a", tool: "quote.generate" });
    assert.equal(answer.error.code, "PREPAY_OFFER_REFUSED");
    assert.match(answer.error.message, why);
    assert.equal(cheated.chain.history.size, 0, "nothing was sent");
  }

  const without = await world();
  const refused = await without.toolset({ fetchImpl: gatewayStub(without, { refuseFirst: true }).fetchImpl }).call({ serviceId: "tab.demo.a", tool: "quote.generate" });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, "LIMIT_EXCEEDED");
  assert.equal(refused.error.requiredBaseUnits, "1000000");
});

test("auto-settle pays the tab on chain once the open amount reaches the threshold", async () => {
  const w = await world({ autoSettle: "1000000" });
  await w.deliver(1);
  const output = await w.toolset({ fetchImpl: gatewayStub(w).fetchImpl }).call({ serviceId: "tab.demo.a", tool: "quote.generate" });
  assertSchema("tab_call", output);
  assert.equal(output.autoSettle.reason, "threshold");
  assert.equal(output.autoSettle.outcome, "settled", JSON.stringify(output.autoSettle));
  assert.equal(w.chain.history.get(`${DID} umec`).length, 1);
});

test("auto-settle settles at most once per call: a refusal after the settlement is returned as it is", async () => {
  const w = await world({ autoSettle: "1000000" });
  await w.deliver(1);
  // A service that refuses on credit every time, and records a delivery before
  // the repeat, so a second settlement would have something to pay.
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 2) await w.deliver(1);
    return {
      status: 402,
      headers: { "tab-charge-amount": "1000000", "tab-charge-asset": MEC, "tab-charge-service": "tab.demo.a", "tab-charge-tool": "quote.generate", "tab-open-tab": "1000000", "tab-headroom": "0" },
      json: async () => ({ ok: false }),
    };
  };
  const output = await w.toolset({ fetchImpl }).call({ serviceId: "tab.demo.a", tool: "quote.generate" });
  assertSchema("tab_call", output);
  assert.equal(output.ok, false);
  assert.equal(output.error.code, "LIMIT_EXCEEDED");
  assert.equal(output.autoSettle.reason, "limit");
  assert.equal(output.autoSettle.outcome, "settled");
  assert.equal(calls, 2, "the call was made once more after the settlement, and no more");
  assert.equal(w.chain.history.get(`${DID} umec`).length, 1, "one settlement, not one per refusal");
});

// ---------------------------------------------------------------- the protocol

test("a real MCP client sees exactly four tools and gets schema-valid results from the chain", async () => {
  const w = await world();
  await w.deliver(1);
  const server = await createTabMcpServer({ settings: w.settings, chain: w.chain, signingFor: w.signingFor, logger: silent });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" }, { capabilities: {} });
  await Promise.all([client.connect(clientTransport), server.server.connect(serverTransport)]);
  try {
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), ["tab_call", "tab_discover", "tab_settle", "tab_status"]);
    const discovered = await client.callTool({ name: "tab_discover", arguments: {} });
    assert.notEqual(discovered.isError, true);
    assert.equal(discovered.structuredContent.services.length, 2);
    const status = await client.callTool({ name: "tab_status", arguments: {} });
    assert.equal(status.structuredContent.person.tier, "credit");
    const link = await client.callTool({ name: "tab_settle", arguments: { serviceId: "tab.demo.a", mode: "link" } });
    assert.notEqual(link.isError, true, "an owner link is a success, not an error");
    assert.equal(link.structuredContent.outcome, "owner_link");
    const refused = await client.callTool({ name: "tab_discover", arguments: { limit: 0 } });
    assert.equal(refused.isError, true);
    assert.equal(refused.structuredContent.error.code, "INPUT_INVALID");
    const unknown = await client.callTool({ name: "tab_dispute", arguments: {} });
    assert.equal(unknown.isError, true);
  } finally {
    await client.close();
    await server.server.close();
  }
});

test("the HTTP transport refuses a non-loopback bind while it holds an agent key", async () => {
  const w = await world();
  const server = await createTabMcpServer({ settings: w.settings, chain: w.chain, logger: silent });
  const served = await server.serveHttp({ port: 1, host: "0.0.0.0" });
  assert.equal(served.ok, false);
  assert.equal(served.error.code, "HTTP_BIND_REFUSED");
});

// ---------------------------------------------------------------- doctor and connect

const restFetch = (chainId) => async () => ({ status: 200, headers: {}, json: async () => ({ default_node_info: { network: chainId }, application_version: { version: "v2.0.20" } }) });

test("tab doctor checks the key, the network, the contracts and the agent's registration", async () => {
  const w = await world();
  const report = await runDoctor({ settings: w.settings, chain: w.chain, fetchImpl: restFetch("mechain_400-1") });
  const by = Object.fromEntries(report.checks.map((check) => [check.name, check]));
  assert.equal(by["agent-key"].status, "pass");
  assert.equal(by["rpc"].status, "pass");
  assert.equal(by["chain"].status, "pass");
  for (const kind of ["tab-book", "tab-registry", "tab-bond"]) assert.equal(by[kind].status, "pass", by[kind].detail);
  assert.equal(by["agent-registration"].status, "pass", by["agent-registration"].detail);
  assert.match(by["agent-registration"].detail, new RegExp(DID));
  assert.equal(by["authorisations"].status, "warn", "tab.demo.b is listed but not authorised");
  assert.match(by["authorisations"].detail, /tab\.demo\.b/);
  assert.equal(by["gas"].status, "pass");
  assert.equal(report.ok, true);
  assert.ok(!JSON.stringify(report).includes(MNEMONIC.split(" ")[0] + " " + MNEMONIC.split(" ")[1]), "no key material is printed");

  w.chain.revokeAgent(w.agent);
  const revoked = await runDoctor({ settings: w.settings, chain: w.chain, fetchImpl: restFetch("mechain_400-1") });
  assert.equal(revoked.checks.find((c) => c.name === "agent-registration").status, "fail");
  assert.equal(revoked.ok, false);

  const wrongChain = await runDoctor({ settings: w.settings, chain: w.chain, fetchImpl: restFetch("me-chain") });
  assert.equal(wrongChain.checks.find((c) => c.name === "chain").status, "fail");
  const noContracts = await runDoctor({ settings: { ...w.settings, contracts: {} }, chain: w.chain, fetchImpl: restFetch("mechain_400-1") });
  assert.equal(noContracts.checks.find((c) => c.name === "tab-book").status, "fail");
});

test("connect writes the key file's path, never a key, and the stanza passes the secret check", async () => {
  const w = await world();
  const env = stanzaEnv(w.settings, { TAB_AGENT_MNEMONIC_FILE: "/home/agent/.tab/agent.mnemonic", TAB_AGENT_MNEMONIC: MNEMONIC, TAB_AGENT_PRIVATE_KEY: "ab".repeat(32) });
  assert.equal(env["TAB_AGENT_MNEMONIC_FILE"], "/home/agent/.tab/agent.mnemonic");
  assert.equal(env["TAB_AGENT_MNEMONIC"], undefined);
  assert.equal(env["TAB_AGENT_PRIVATE_KEY"], undefined);
  assert.equal(env["TAB_BOOK_ADDRESS"], w.chain.book);
  assert.equal(env["NEXT_PUBLIC_APP_URL"], "http://app.test");
  assert.equal(assertNoSecret(buildTabStanza(env)).ok, true);
  assert.equal(assertNoSecret(buildTabStanza({ TAB_AGENT_MNEMONIC_FILE: MNEMONIC })).ok, false, "a mnemonic under a file name is still a secret");
  assert.equal(assertNoSecret(buildTabStanza({ TAB_AGENT_MNEMONIC: MNEMONIC })).ok, false);
});

test("settings read the chain, contracts, key source and ceilings from the environment", async () => {
  const env = {
    ME_CHAIN_ID: "mechain_400-1",
    TAB_BOOK_ADDRESS: new FakeMeChain().book,
    TAB_REGISTRY_ADDRESS: "not-an-address",
    TAB_AGENT_MNEMONIC_FILE: "/nonexistent/agent.mnemonic",
    TAB_PREPAY_MAX_BASE_UNITS: "2000000",
    TAB_SERVICE_DIRECTORY: "http://127.0.0.1:44010/services",
    NEXT_PUBLIC_APP_URL: "http://localhost:44000/",
  };
  const settings = await resolveTabMcpSettings({ config: false, env, logger: silent });
  assert.equal(settings.rpcUrl, ME_TESTNET.rpcUrl);
  assert.equal(settings.contracts.book, env.TAB_BOOK_ADDRESS);
  assert.equal(settings.contracts.registry, undefined, "a malformed address is ignored");
  assert.equal(settings.prepayMax, 2_000_000n);
  assert.equal(settings.appUrl, "http://localhost:44000");
  assert.match(settings.sources["agentKey"], /TAB_AGENT_MNEMONIC_FILE/);
  const loaded = await settings.agentKey();
  assert.equal(loaded.ok, false, "the key loads only when asked, and a missing file is a named failure");
  const both = await resolveTabMcpSettings({ config: false, env: { TAB_AGENT_MNEMONIC: "x", TAB_AGENT_PRIVATE_KEY: "y" }, logger: silent });
  assert.equal(both.agentKey, undefined, "two key sources are refused");
});

test("tab key creates the agent's own key in a mode 600 file and prints only its address and public key", async () => {
  const { runCli } = await import("../dist/cli/index.js");
  const { readFileSync, statSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "tab-key-"));
  const path = join(dir, "agent.mnemonic");
  const out = [];
  const err = [];
  const io = { out: (line) => out.push(line), err: (line) => err.push(line) };
  assert.equal(await runCli(["key", "--new", path, "--json"], { io }), 0);
  const printed = JSON.parse(out.join("\n"));
  assert.match(printed.address, /^me1/);
  assert.equal(Buffer.from(printed.pubkey, "base64").length, 33);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const words = readFileSync(path, "utf8").trim();
  assert.equal(words.split(/\s+/).length, 24);
  assert.ok(!out.join("\n").includes(words.split(" ").slice(0, 3).join(" ")), "the mnemonic is never printed");
  assert.equal(await runCli(["key", "--new", path], { io }), 1, "an existing file is never overwritten");

  const again = [];
  assert.equal(await runCli(["key"], { io: { out: (line) => again.push(line), err: () => {} }, env: { TAB_AGENT_MNEMONIC_FILE: path } }), 0);
  assert.deepEqual(again, [`address ${printed.address}`, `pubkey  ${printed.pubkey}`]);
});

test("connect writes absolute paths for a key file and a directory file named relatively", async () => {
  const w = await world();
  const env = stanzaEnv({ ...w.settings, serviceDirectory: "services.json" }, { TAB_AGENT_MNEMONIC_FILE: "keys/agent.mnemonic" }, "/home/agent/work");
  assert.equal(env["TAB_AGENT_MNEMONIC_FILE"], "/home/agent/work/keys/agent.mnemonic");
  assert.equal(env["TAB_SERVICE_DIRECTORY"], "/home/agent/work/services.json");
  assert.equal(stanzaEnv({ ...w.settings, serviceDirectory: "http://127.0.0.1:44010/services" }, {}, "/x")["TAB_SERVICE_DIRECTORY"], "http://127.0.0.1:44010/services");
});

test("tab agent new creates the key under ~/.tab/keys, never prints it, and signs the owner's add-agent consent", async () => {
  const { runCli, TAB_DEPLOYMENTS } = await import("../dist/index.js");
  const { verifyAddAgentConsent } = await import("@tabai/chain");
  const { chmodSync, readFileSync, readdirSync, statSync } = await import("node:fs");
  const book = new FakeMeChain().book;
  const home = mkdtempSync(join(tmpdir(), "tab-home-"));
  const dir = mkdtempSync(join(tmpdir(), "tab-agent-"));
  const env = { HOME: home };
  const out = [];
  const err = [];
  const io = { out: (line) => out.push(line), err: (line) => err.push(line) };
  const run = (...argv) => {
    out.length = 0;
    err.length = 0;
    return runCli(["agent", "new", ...argv], { io, cwd: dir, env });
  };
  assert.equal(await run("--owner-did", DID, "--network", "testnet", "--book", book, "--json"), 0, err.join("\n"));
  const printed = JSON.parse(out.join("\n"));
  const keys = join(home, ".tab", "keys");
  assert.equal(printed.mnemonicFile, join(keys, `testnet-${printed.address}.mnemonic`));
  assert.equal(statSync(printed.mnemonicFile).mode & 0o777, 0o600);
  assert.equal(statSync(keys).mode & 0o777, 0o700);
  assert.equal(statSync(join(home, ".tab")).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(dir), [], "nothing lands in the working directory");
  const words = readFileSync(printed.mnemonicFile, "utf8").trim();
  assert.ok(!JSON.stringify([out, err]).includes(words.split(" ").slice(0, 2).join(" ")), "the mnemonic is never printed");
  const pubkey = Buffer.from(printed.pubkey, "base64");
  const consent = Buffer.from(printed.consent, "base64");
  assert.equal(pubkey.length, 33);
  assert.equal(consent.length, 64);
  assert.equal(value(verifyAddAgentConsent({ chainId: "mechain_400-1", book, ownerDid: DID }, pubkey, consent)), true);
  assert.equal(value(verifyAddAgentConsent({ chainId: "mechain_400-1", book, ownerDid: "1" }, pubkey, consent)), false);

  // With no book named, the consent is for Tab's own on the network, and a directory left open is closed.
  chmodSync(keys, 0o755);
  assert.equal(await run("--owner-did", DID, "--network", "mainnet"), 0, err.join("\n"));
  const file = readdirSync(keys).find((name) => name.startsWith("mainnet-"));
  assert.ok(file !== undefined);
  assert.equal(statSync(keys).mode & 0o777, 0o700);
  assert.ok(err.some((line) => line.includes(join(keys, file))), "the printed file is the one written");
  assert.ok(err.some((line) => line.includes(`tab-book ${TAB_DEPLOYMENTS["me-chain"].book} (Tab's own)`)));
  const line = (name) => Buffer.from(out.find((text) => text.startsWith(name)).split(/\s+/)[1], "base64");
  assert.equal(value(verifyAddAgentConsent({ chainId: "me-chain", book: TAB_DEPLOYMENTS["me-chain"].book, ownerDid: DID }, line("pubkey"), line("consent"))), true);

  // The steps it prints run as they stand: with the key, and on the network it was made for.
  assert.deepEqual(err.slice(-2), ["connect", "doctor"].map((command) => `  TAB_AGENT_MNEMONIC_FILE=${join(keys, file)} tab ${command} --network mainnet`));

  // --out still chooses the place, and an existing file is never replaced.
  const chosen = join(dir, "b.mnemonic");
  assert.equal(await run("--owner-did", DID, "--out", "b.mnemonic"), 0, err.join("\n"));
  assert.equal(statSync(chosen).mode & 0o777, 0o600);
  assert.ok(!err.some((text) => text.startsWith("Warning")), "outside a work tree there is nothing to warn about");
  const before = readFileSync(chosen, "utf8");
  assert.equal(await run("--owner-did", DID, "--out", chosen), 1, "never over an existing key file");
  assert.equal(readFileSync(chosen, "utf8"), before);

  const files = readdirSync(keys).length;
  assert.equal(await run("--book", book), 1, "the owner must be named");
  assert.equal(await run("--owner-did", DID, "--book", "me1notanaddress"), 1, "a book that is no address is refused, never replaced by Tab's own");
  env.TAB_REGISTRY_ADDRESS = new FakeMeChain().registry;
  assert.equal(await run("--owner-did", DID), 1, "beside another deployment's registry the book must be named");
  delete env.TAB_REGISTRY_ADDRESS;
  assert.equal(readdirSync(keys).length, files, "a refusal writes no key");
  assert.equal(await runCli(["agent", "list"], { io, cwd: dir, env }), 1);
});

test("tab mcp says which key it holds when it starts, without reading it", async () => {
  const { spawn } = await import("node:child_process");
  const { TAB_BIN_PATH } = await import("../dist/index.js");
  const started = async (env) => {
    const child = spawn(process.execPath, [TAB_BIN_PATH, "mcp"], { cwd: mkdtempSync(join(tmpdir(), "tab-mcp-")), env: { PATH: process.env.PATH, HOME: tmpdir(), ...env }, stdio: ["pipe", "ignore", "pipe"] });
    let text = "";
    for await (const chunk of child.stderr) {
      text += String(chunk);
      if (/serving on stdio.*\n/.test(text)) break;
    }
    child.kill();
    return JSON.parse(/\{.*\}/.exec(text.split("\n").find((line) => line.includes("serving on stdio")))[0]);
  };
  // The file does not exist: naming it is all that happens before something needs the key.
  assert.equal((await started({ TAB_AGENT_MNEMONIC_FILE: "/nowhere/agent.mnemonic" })).agent, "the key from env TAB_AGENT_MNEMONIC_FILE (/nowhere/agent.mnemonic)");
  assert.equal((await started({})).agent, null);
});

test("a key directory that is a symbolic link is refused, and what it leads to is left as it was", async () => {
  const { runCli } = await import("../dist/index.js");
  const { chmodSync, mkdirSync, readdirSync, statSync, symlinkSync } = await import("node:fs");
  const home = mkdtempSync(join(tmpdir(), "tab-home-"));
  const target = mkdtempSync(join(tmpdir(), "tab-elsewhere-"));
  chmodSync(target, 0o755);
  mkdirSync(join(home, ".tab"));
  symlinkSync(target, join(home, ".tab", "keys"));
  const err = [];
  const run = (...argv) => runCli(["agent", "new", "--owner-did", DID, ...argv], { io: { out: () => {}, err: (line) => err.push(line) }, cwd: home, env: { HOME: home } });
  assert.equal(await run(), 1);
  assert.match(err.join("\n"), /is a symbolic link, so nothing was written or changed; name the key's file with --out <path>/);
  assert.deepEqual([statSync(target).mode & 0o777, readdirSync(target)], [0o755, []]);
  assert.equal(await run("--out", "agent.mnemonic"), 0, err.join("\n"));
});

test("a key file inside a git work tree that does not ignore it is warned about, and only then", async () => {
  const { runCli, commitWarning } = await import("../dist/index.js");
  const { execFileSync } = await import("node:child_process");
  const { mkdirSync, realpathSync } = await import("node:fs");
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "tab-repo-")));
  execFileSync("git", ["init", "--quiet", repo]);
  writeFileSync(join(repo, ".gitignore"), "private/\n");
  mkdirSync(join(repo, "private"));
  const err = [];
  const io = { out: () => {}, err: (line) => err.push(line) };
  const env = { HOME: repo };
  const warned = async (...argv) => {
    err.length = 0;
    assert.equal(await runCli(argv, { io, cwd: repo, env }), 0, err.join("\n"));
    return err.filter((line) => line.startsWith("Warning"));
  };
  const [first, ...rest] = await warned("agent", "new", "--owner-did", DID, "--out", "agent.mnemonic", "--json");
  assert.deepEqual(rest, []);
  assert.ok(first.includes(join(repo, "agent.mnemonic")) && first.includes(repo) && first.includes(join(repo, ".gitignore")), first);
  assert.equal((await warned("key", "--new", join(repo, "other.mnemonic"))).length, 1);
  assert.deepEqual(await warned("agent", "new", "--owner-did", DID, "--out", "private/agent.mnemonic"), []);
  assert.equal((await warned("agent", "new", "--owner-did", DID)).length, 1, "a home directory kept in git is a work tree too");

  // A linked work tree's .git is a file, and one git cannot read still counts as a work tree.
  const linked = realpathSync(mkdtempSync(join(tmpdir(), "tab-linked-")));
  writeFileSync(join(linked, ".git"), "gitdir: /nowhere\n");
  assert.match(commitWarning(join(linked, "agent.mnemonic")), /could publish this key/);
});
