/**
 * The SDK surface assertions, in one place.
 *
 * Most are already asserted where the surface lives, and are named here rather
 * than duplicated, so a change to one of them fails exactly one test file:
 *
 * - strategy resolution order: `strategy-registry.test.mjs`;
 * - the duplicate-id replacement warning: `strategy-registry.test.mjs`;
 * - the 402 repeat path: `client-402.test.mjs`;
 * - post-paid accrual after the handler: `post-paid.test.mjs`;
 * - hook ordering: `proxy.test.mjs`.
 *
 * What this file adds is the one assertion none of them can make alone: the
 * whole seam in one run. A strategy registered through the seam settles and
 * returns a receipt, the proxy forwards a metered request, and a hook attaches
 * that settlement to the delivery. The strategy here is a structural double:
 * the ME settlement strategy is the chain layer's, and plugs into this same seam.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { TAB_HEADER, parseChargeHeaders } from "../dist/http/index.js";
import { createStrategyRegistry, settlementUnavailable } from "../dist/payments/index.js";
import { tabPostPaid } from "../dist/server/index.js";
import { createTabProxy } from "../dist/proxy/index.js";
import * as sdk from "../dist/index.js";
import { MEC_TESTNET, TESTNET, claimHeaders, meAddress, txHash } from "./helpers.mjs";

const PAYER = meAddress(1);
const SERVICE_ID = "tab.demo.a";
const TOOL = "summarise";
const TX = txHash(0xee);
const DID = "did:me:person-1";
const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

/** A strategy that answers a settle with a receipt and never touches a chain. */
function doubleStrategy() {
  return {
    id: "double",
    chainIds: [TESTNET],
    supports: (asset) => asset.chainId === TESTNET && asset.denom === "umec",
    quote: async (request) => ({ ok: true, value: { amount: request.amount, asset: request.asset, feeNote: "" } }),
    settle: async (request) => ({
      ok: true,
      value: {
        strategyId: "double",
        chainId: TESTNET,
        txHash: TX,
        asset: request.asset,
        amount: request.amount,
        payer: request.agent,
        serviceId: request.serviceId,
        settledThroughSeq: 4n,
        submittedAt: 1,
      },
    }),
  };
}

test("the seam end to end: strategy, receipt, metered proxy, and a hook attaching the settlement", async () => {
  // 1. A settlement goes through the strategy seam and comes back as a receipt.
  const registry = createStrategyRegistry({ inherit: false, logger: silent });
  registry.register(doubleStrategy());
  const resolved = registry.resolve({ asset: MEC_TESTNET });
  assert.ok(resolved.ok);
  const settled = await resolved.value.settle({ agent: PAYER, serviceId: SERVICE_ID, asset: MEC_TESTNET, amount: 5_000_000n });
  assert.ok(settled.ok);
  assert.equal(settled.value.txHash, TX);
  assert.equal(settled.value.settledThroughSeq, 4n);

  // 2. The Service keeps what it knows about settlements. In production that is
  //    the indexer's settlement feed; here it is one row.
  const settlementsOf = new Map([
    [
      PAYER,
      {
        txHash: settled.value.txHash,
        did: DID,
        payer: PAYER,
        serviceId: SERVICE_ID,
        denom: "umec",
        amount: settled.value.amount,
        throughSeq: 4n,
      },
    ],
  ]);

  // 3. A metered request goes through the proxy and a hook attaches the settlement.
  const deliveries = [];
  const metering = tabPostPaid({
    serviceId: SERVICE_ID,
    asset: MEC_TESTNET,
    tabBook: {
      async recordDelivery(delivery) {
        deliveries.push(delivery);
        return { ok: true, value: { charged: 1_000_000n, openAfter: 1_000_000n, headroomAfter: 4_000_000n, recordedAt: 1 } };
      },
      async openAmountOf() {
        return { ok: true, value: 0n };
      },
    },
    priceOf: () => ({ tool: TOOL, units: 1, unitPrice: 1_000_000n }),
    logger: silent,
  });
  const attached = [];
  const proxy = createTabProxy({
    upstream: "https://upstream.example",
    hooks: [
      {
        name: "settlement-lookup",
        after: async (context) => {
          const agent = context.request.headers.get(TAB_HEADER.agent);
          const view = agent === null ? undefined : settlementsOf.get(agent);
          if (view !== undefined) {
            context.settlement = view;
            attached.push(view);
          }
          return { ok: true, value: undefined };
        },
      },
    ],
    metering,
    fetchImpl: async () => new Response("summary", { status: 200 }),
    logger: silent,
  });

  const result = await proxy.proxy(
    new Request("https://service.example/v1/summarise", {
      method: "POST",
      headers: { [TAB_HEADER.agent]: PAYER, ...claimHeaders() },
      body: "text",
    }),
  );

  assert.equal(result.kind, "delivered");
  assert.equal(await result.response.text(), "summary");
  assert.equal(deliveries.length, 1, "the delivery was recorded after the upstream answered");
  assert.equal(deliveries[0].claim.nonce, 7n, "the Agent's claim travels with the delivery");
  const block = parseChargeHeaders(result.response.headers);
  assert.ok(block.ok && block.value !== undefined);
  assert.equal(block.value.amount, 1_000_000n);
  assert.ok(result.settlement, "the settlement the hook looked up is attached");
  assert.equal(result.settlement.txHash, TX);
  assert.equal(result.settlement.throughSeq, 4n);
  assert.equal(attached.length, 1);
});

test("the package root exports the seams and the ME constants", () => {
  for (const name of [
    "tabPostPaid",
    "createTab402Client",
    "createTabProxy",
    "createTabToolset",
    "createStrategyRegistry",
    "parseChargeHeaders",
    "readPrepayProof",
    "paymentRequiredHeaders",
    "ME_TESTNET",
    "ME_MAINNET",
    "MEC",
    "USDT",
    // What a script needs to register a service, a person and an agent from code.
    "createMnemonicFile",
    "formatBaseUnits",
    "isNotFound",
    "lookupTier",
    "parseDisplayAmount",
    "readMeId",
    "signAddAgentConsent",
  ]) {
    assert.ok(name in sdk, `${name} is exported`);
  }
  const unavailable = settlementUnavailable("for the test");
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.error.category, "UNAVAILABLE");
  assert.equal(unavailable.error.code, "SETTLEMENT_STRATEGY_UNAVAILABLE");
});
