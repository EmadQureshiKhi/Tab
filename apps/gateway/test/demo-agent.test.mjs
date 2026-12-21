/**
 * The demo agent's whole journey, in process: the MCP tools (the SDK's
 * toolset over the agent's key) call this gateway, which meters onto the
 * contracts' stand-in and records in batches. The journey is the same module
 * `scripts/demo-agent.mjs` runs against a deployment, so this is that script's
 * test: discover, call on credit, hit a 402 and prepay, then the owner's link.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { createTabToolset, resolveTabMcpSettings } from "@trytabai/sdk";

import { runDemoAgent } from "../../../scripts/demo-agent-steps.mjs";
import { DEMO_SERVICES, DID, world } from "./helpers.mjs";

const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

async function setup({ prepay = true, limit = 15_000_000n } = {}) {
  const deliver = async (service, tool, body) => {
    const input = JSON.parse(body || "{}");
    const result =
      tool === "explain.msgs"
        ? { verdict: "ok", sentence: `${input.signer} sends 0.00000001 MEC to ${input.signer}.` }
        : tool === "watch.address"
          ? { address: input.address, balances: ["1 MEC"], latest: [] }
          : tool === "grants.review"
            ? { address: input.address, grants: [] }
            : { address: input.address, verifiedHuman: true, kycLevel: 2 };
    return new Response(JSON.stringify({ ok: true, service: service.serviceId, tool, result }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const w = await world({ limit, deliver, services: DEMO_SERVICES });
  for (const service of DEMO_SERVICES) w.chain.setBond(service.serviceId, "umec", 50_000_000n);
  const settings = await resolveTabMcpSettings({
    config: false,
    env: {},
    logger: silent,
    contracts: { book: w.chain.book, registry: w.chain.registry, bond: w.chain.bond },
    agentKey: async () => ({ ok: true, value: w.agentKey }),
    appUrl: "http://localhost:44000",
    serviceDirectory: "http://gateway.test/services",
    ...(prepay ? { prepayMax: 2_000_000n } : {}),
  });
  const viaGateway = (url, init = {}) => w.gateway.app.request(String(url), init);
  const toolset = createTabToolset({
    settings,
    chain: w.chain,
    signingFor: (key, chain, granter) => chain.signer(key.address, granter === undefined ? {} : { feeGranter: granter }),
    fetchImpl: viaGateway,
    directoryFetch: viaGateway,
    now: () => w.clock.ms,
    logger: silent,
  });
  const invoked = [];
  const invoke = async (name, input) => {
    // The gateway flushes on its interval; here, before every status read.
    if (name === "tab_status") await w.gateway.queue.drain();
    invoked.push(name);
    const result = await toolset.invoke(name, input);
    assert.equal(result.ok, true);
    return result.value;
  };
  return { w, invoke, invoked, toolset };
}

test("the demo agent discovers, calls on credit, prepays at the limit and gets the owner's settle links", async () => {
  const { w, invoke, invoked } = await setup();
  const lines = [];
  const record = await runDemoAgent(invoke, { log: (line) => lines.push(line) });
  assert.equal(record.calls.filter((call) => call.ok && call.prepaid === null).length, 12, "three calls to each service on credit");
  assert.ok(record.prepaid !== null);
  assert.match(record.prepaid.txHash, /^[0-9A-F]{64}$/);
  assert.equal(record.prepaid.payTo, w.chain.book);
  assert.equal(w.ledger.state(record.prepaid.ref), "served");
  assert.deepEqual(record.settleLinks.map((entry) => entry.serviceId).sort(), ["tab.demo.c", "tab.explain", "tab.grants", "tab.watch"]);
  for (const entry of record.settleLinks) {
    const link = new URL(entry.link);
    assert.equal(link.pathname, "/settle");
    assert.equal(link.searchParams.get("did"), DID);
  }
  const tabA = w.chain.tabs.get(`${DID} tab.explain umec`);
  assert.equal(tabA.lastSeq, 3, "every credit call was recorded on chain");
  assert.equal(w.gateway.unrecorded.length, 0);
  assert.ok(invoked.includes("tab_discover") && invoked.includes("tab_settle"));
  assert.ok(lines.some((line) => line.includes("prepaid in")));
});

test("the demo agent fails loudly when the 402 cannot be prepaid", async () => {
  const { invoke } = await setup({ prepay: false });
  await assert.rejects(runDemoAgent(invoke), /the 402 came without a prepay/);
});

test("the demo agent fails loudly when the person is not at the credit tier", async () => {
  const { w, invoke } = await setup();
  w.chain.setMeId(w.owner.address, { did: DID, active: true, kycLevel: 1, regionId: "me_earth" });
  await assert.rejects(runDemoAgent(invoke), /not at the credit tier/);
});

test("parallel tab_calls to one service go out one at a time, so neither refuses the other's nonce", async () => {
  const { toolset, w } = await setup();
  const outputs = await Promise.all([1, 2, 3].map(() => toolset.call({ serviceId: "tab.watch", tool: "watch.address", arguments: { address: w.owner.address } })));
  assert.deepEqual(outputs.map((output) => output.ok), [true, true, true], JSON.stringify(outputs.map((output) => output.error)));
});
