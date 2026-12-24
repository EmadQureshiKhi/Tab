/**
 * Every tool input and output validates against the schema the tool declares.
 *
 * The schemas are not checked against a copy written for the test. They are
 * checked against the exact objects `tools/list` serves, imported from the same
 * module the server imports, so a schema that drifts from the payload fails here
 * rather than in a model's context window.
 *
 * Nothing here touches a chain, a key, or a network: `tab_call` is answered by
 * stubbed Services. The chain-backed tools are in `mcp-chain.test.mjs`.
 */

import assert from "node:assert/strict";
import { test } from "node:test";


import {
  TAB_TOOLS,
  createTabToolset,
  tabToolByName,
  validateJsonValue,
} from "../dist/mcp/index.js";
import { ME_TESTNET } from "@tabai/shared";
import { TESTNET, claimHeaders, meAddress } from "./helpers.mjs";

const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

const SERVICE_ID = "tab.demo.a";
const TOOL = "quote";
const AGENT = meAddress(1);
const MEC = `${TESTNET}:umec`;

const settings = (overrides = {}) => ({
  rpcUrl: ME_TESTNET.rpcUrl,
  contracts: {},
  appUrl: undefined,
  serviceDirectory: undefined,
  agentKey: undefined,
  feeGranter: undefined,
  prepayMax: undefined,
  agent: AGENT,
  ownerDid: undefined,
  indexerUrl: undefined,
  network: ME_TESTNET,
  restUrl: ME_TESTNET.restUrl,
  services: [],
  strategyId: undefined,
  claimSigner: undefined,
  prepay: undefined,
  autoSettle: undefined,
  sources: {},
  ...overrides,
});

/** Asserts a payload against the schema its tool published, with a readable failure. */
function assertMatchesOutputSchema(toolName, payload) {
  const declaration = tabToolByName(toolName);
  assert.ok(declaration !== undefined, `${toolName} is declared`);
  const outcome = validateJsonValue(declaration.outputSchema, payload, `${toolName} output`);
  assert.ok(outcome.ok, `${toolName} output does not match its declared schema: ${outcome.ok ? "" : outcome.error.message}`);
}

// ---------------------------------------------------------------- declarations

test("every declared tool carries an input and an output schema this validator understands", () => {
  assert.equal(TAB_TOOLS.length, 4);
  assert.deepEqual(
    TAB_TOOLS.map((tool) => tool.name),
    ["tab_discover", "tab_call", "tab_status", "tab_settle"],
  );
  for (const tool of TAB_TOOLS) {
    // An empty object is not valid input for every tool, but validating it proves
    // the schema itself uses no keyword the validator silently ignores: an
    // unsupported keyword fails with SCHEMA_KEYWORD_UNSUPPORTED rather than a
    // field problem.
    for (const schema of [tool.inputSchema, tool.outputSchema]) {
      const outcome = validateJsonValue(schema, {}, `${tool.name} schema`);
      if (!outcome.ok) {
        assert.notEqual(
          outcome.error.code,
          "SCHEMA_KEYWORD_UNSUPPORTED",
          `${tool.name} declares a keyword nothing enforces: ${outcome.error.message}`,
        );
      }
    }
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.outputSchema.type, "object");
  }
});

test("only tab_discover and tab_status are read-only, and tab_settle alone is destructive", () => {
  for (const tool of TAB_TOOLS) {
    const expectedReadOnly = tool.name !== "tab_call" && tool.name !== "tab_settle";
    assert.equal(tool.annotations.readOnlyHint, expectedReadOnly, `${tool.name} readOnlyHint`);
  }
  for (const tool of TAB_TOOLS) {
    assert.equal(tool.annotations.destructiveHint, tool.name === "tab_settle", `${tool.name} destructiveHint`);
  }
});

// ---------------------------------------------------------------- tab_call

/** A Service that answers with the charge headers a metered Service reports. */
function serviceFetch({ status = 200, amount = "10000", openAmount = "10000", headroom = "4740000", body = { quote: "a quote" } } = {}) {
  return async () => ({
    status,
    headers: {
      "tab-charge-amount": amount,
      "tab-charge-asset": MEC,
      "tab-charge-service": SERVICE_ID,
      "tab-charge-tool": TOOL,
      "tab-open-tab": openAmount,
      "tab-headroom": headroom,
    },
    json: async () => body,
  });
}

test("tab_call meters a served call and reports the charge and the tab", async () => {
  const urls = [];
  const toolset = createTabToolset({
    settings: settings({ services: [{ serviceId: SERVICE_ID, endpoint: "http://service.test/" }] }),
    fetchImpl: async (url, init) => {
      urls.push(String(url));
      return serviceFetch()(url, init);
    },
    logger: silent,
  });
  const output = await toolset.call({ serviceId: SERVICE_ID, tool: TOOL, arguments: { topic: "credit" } });
  assertMatchesOutputSchema("tab_call", output);

  // The tool lives under `/meter/` off the Service's root, the shape Tab's
  // gateway serves; a trailing slash on the endpoint is not doubled.
  assert.equal(urls[0], "http://service.test/meter/quote");
  assert.equal(output.ok, true);
  assert.deepEqual(output.result, { quote: "a quote" });
  assert.deepEqual(output.charge, { amountBaseUnits: "10000", asset: MEC, tool: TOOL });
  assert.equal(output.tab.openAmountBaseUnits, "10000");
  assert.equal(output.tab.headroomBaseUnits, "4740000");
});

test("tab_call answers a 402 with LIMIT_EXCEEDED and both figures, and never throws", async () => {
  const toolset = createTabToolset({
    settings: settings({ services: [{ serviceId: SERVICE_ID, endpoint: "http://service.test" }] }),
    fetchImpl: serviceFetch({ status: 402, amount: "50000", openAmount: "4750000", headroom: "0" }),
    logger: silent,
  });
  const output = await toolset.call({ serviceId: SERVICE_ID, tool: TOOL });
  assertMatchesOutputSchema("tab_call", output);

  assert.equal(output.ok, false);
  assert.equal(output.error.category, "LIMIT");
  assert.equal(output.error.code, "LIMIT_EXCEEDED");
  assert.equal(output.error.requiredBaseUnits, "50000", "the model is told what the call needs");
  assert.equal(output.error.headroomBaseUnits, "0", "and what it has, so it can decide to settle");
  assert.match(output.error.message, /settle what is open, then call again \(tab_settle pays, or gives the owner a link\)/);
  assert.equal(output.result, undefined);

  // A new customer owes nothing, so settling is not what they are told to do.
  const nothingOwed = createTabToolset({
    settings: settings({ services: [{ serviceId: SERVICE_ID, endpoint: "http://service.test" }] }),
    fetchImpl: serviceFetch({ status: 402, amount: "50000", openAmount: "0", headroom: "0" }),
    logger: silent,
  });
  const { message } = (await nothingOwed.call({ serviceId: SERVICE_ID, tool: TOOL })).error;
  assert.match(message, /nothing is open on this tab, so settling it does not help: credit is at most the Bonds of the services the person's agents have authorised/);
  assert.doesNotMatch(message, /tab_settle/);
});

test("tab_call passes a Tab-speaking Service's own refusal through, and maps a plain status otherwise", async () => {
  const withBody = createTabToolset({
    settings: settings({ services: [{ serviceId: SERVICE_ID, endpoint: "http://service.test" }] }),
    fetchImpl: async () => ({
      status: 403,
      headers: {},
      json: async () => ({
        ok: false,
        error: {
          category: "AUTHORISATION",
          code: "METERING_CLAIM_MISSING",
          message: "a metered request must carry Tab-Agent and the Tab-Claim headers",
          retryable: false,
        },
      }),
    }),
    logger: silent,
  });
  const passed = await withBody.call({ serviceId: SERVICE_ID, tool: TOOL });
  assertMatchesOutputSchema("tab_call", passed);
  assert.equal(passed.ok, false);
  assert.equal(passed.error.category, "AUTHORISATION");
  assert.equal(passed.error.code, "METERING_CLAIM_MISSING", "a model can act on the Service's own code");

  const plain = createTabToolset({
    settings: settings({ services: [{ serviceId: SERVICE_ID, endpoint: "http://service.test" }] }),
    fetchImpl: async () => ({ status: 503, headers: {}, json: async () => "service unavailable" }),
    logger: silent,
  });
  const mapped = await plain.call({ serviceId: SERVICE_ID, tool: TOOL });
  assertMatchesOutputSchema("tab_call", mapped);
  assert.equal(mapped.error.category, "UNAVAILABLE");
  assert.equal(mapped.error.code, "SERVICE_REFUSED");
  assert.equal(mapped.error.retryable, true);
});

test("tab_call repeats the reason a Service gives, in the places APIs put one, bounded and on one line", async () => {
  const reasonOf = async (body) => {
    const toolset = createTabToolset({
      settings: settings({ services: [{ serviceId: SERVICE_ID, endpoint: "http://service.test" }] }),
      fetchImpl: async () => ({ status: 400, headers: {}, json: async () => body }),
      logger: silent,
    });
    const { error } = await toolset.call({ serviceId: SERVICE_ID, tool: TOOL });
    assert.deepEqual([error.category, error.code], ["VALIDATION", "SERVICE_REFUSED"]);
    return error.message.slice(`the service answered 400 for ${TOOL}`.length);
  };
  assert.equal(await reasonOf({ error: 'send {"city": "Nairobi"}' }), ': send {"city": "Nairobi"}');
  assert.equal(await reasonOf({ error: { message: "city is missing" } }), ": city is missing");
  assert.equal(await reasonOf({ message: "city is missing" }), ": city is missing");
  assert.equal(await reasonOf({ detail: "city is missing" }), ": city is missing");
  assert.equal(await reasonOf({ error: "one\n\u202etwo\u0000" }), ": one two");
  assert.equal((await reasonOf({ error: "x".repeat(5_000) })).length, 302);
  for (const body of [{}, null, { error: "  " }, { error: 7 }, "text"]) assert.equal(await reasonOf(body), "");
});

test("tab_call refuses a service with no configured endpoint by name", async () => {
  const toolset = createTabToolset({ settings: settings(), logger: silent });
  const output = await toolset.call({ serviceId: SERVICE_ID, tool: TOOL });
  assertMatchesOutputSchema("tab_call", output);
  assert.equal(output.ok, false);
  assert.equal(output.error.code, "SERVICE_ENDPOINT_UNKNOWN");
  assert.equal(output.error.category, "NOT_FOUND");
});

test("tab_call asks the claim signer for each call and sends its headers", async () => {
  const asked = [];
  const sent = [];
  const toolset = createTabToolset({
    settings: settings({
      services: [{ serviceId: SERVICE_ID, endpoint: "http://service.test" }],
      claimSigner: () => async (request) => {
        asked.push(request);
        return { ok: true, value: claimHeaders() };
      },
    }),
    fetchImpl: async (url, init) => {
      sent.push(init.headers);
      return serviceFetch()(url, init);
    },
    logger: silent,
  });
  const output = await toolset.call({ serviceId: SERVICE_ID, tool: TOOL, asset: MEC });
  assertMatchesOutputSchema("tab_call", output);
  assert.equal(output.ok, true);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].agent, AGENT);
  assert.equal(asked[0].serviceId, SERVICE_ID);
  assert.equal(asked[0].tool, TOOL);
  assert.equal(asked[0].denom, "umec");
  assert.equal(asked[0].units, 1);
  assert.equal(sent[0]["Tab-Claim-Nonce"], "7");
  assert.equal(sent[0]["Tab-Agent"], AGENT);
});

test("a claim signer that fails stops the call before anything is sent", async () => {
  let sent = 0;
  const toolset = createTabToolset({
    settings: settings({
      services: [{ serviceId: SERVICE_ID, endpoint: "http://service.test" }],
      claimSigner: () => async () => {
        throw new Error("key store locked");
      },
    }),
    fetchImpl: async (url, init) => {
      sent += 1;
      return serviceFetch()(url, init);
    },
    logger: silent,
  });
  const output = await toolset.call({ serviceId: SERVICE_ID, tool: TOOL });
  assertMatchesOutputSchema("tab_call", output);
  assert.equal(output.ok, false);
  assert.equal(output.error.code, "CLAIM_SIGNER_FAILED");
  assert.equal(sent, 0);
});

test("tab_call sends the headers a Service's provider builds for that one call", async () => {
  const seen = [];
  const toolset = createTabToolset({
    settings: settings({
      services: [
        {
          serviceId: SERVICE_ID,
          endpoint: "http://service.test",
          headers: (request) => {
            seen.push(request);
            return { "x-service-key": `for:${request.tool}:${request.agent}` };
          },
        },
      ],
    }),
    fetchImpl: async (url, init) => {
      seen.push(init.headers);
      return serviceFetch()(url, init);
    },
    logger: silent,
  });

  const output = await toolset.call({ serviceId: SERVICE_ID, tool: TOOL });
  assertMatchesOutputSchema("tab_call", output);
  assert.equal(output.ok, true);
  assert.equal(seen[0].tool, TOOL);
  assert.equal(seen[0].agent, AGENT);
  assert.equal(seen[0].method, "POST");
  assert.equal(seen[1]["x-service-key"], `for:${TOOL}:${AGENT}`);
});

test("a header provider that throws becomes a failed call, not a dropped transport", async () => {
  const toolset = createTabToolset({
    settings: settings({
      services: [
        {
          serviceId: SERVICE_ID,
          endpoint: "http://service.test",
          headers: () => {
            throw new Error("the capability service is down");
          },
        },
      ],
    }),
    fetchImpl: serviceFetch(),
    logger: silent,
  });
  const output = await toolset.call({ serviceId: SERVICE_ID, tool: TOOL });
  assertMatchesOutputSchema("tab_call", output);
  assert.equal(output.ok, false);
  assert.equal(output.error.code, "SERVICE_HEADERS_FAILED");
  assert.match(output.error.message, /header provider/);
});

test("tab_call refuses a tool name outside the price-list grammar", async () => {
  const toolset = createTabToolset({
    settings: settings({ services: [{ serviceId: SERVICE_ID, endpoint: "http://service.test" }] }),
    fetchImpl: serviceFetch(),
    logger: silent,
  });
  const output = await toolset.call({ serviceId: SERVICE_ID, tool: "x".repeat(65) });
  assertMatchesOutputSchema("tab_call", output);
  assert.equal(output.error.code, "INPUT_INVALID");
});

test("tab_call refuses an undeclared argument rather than passing it through", async () => {
  const toolset = createTabToolset({
    settings: settings({ services: [{ serviceId: SERVICE_ID, endpoint: "http://service.test" }] }),
    fetchImpl: serviceFetch(),
    logger: silent,
  });
  const output = await toolset.call({ serviceId: SERVICE_ID, tool: TOOL, agent: AGENT });
  assertMatchesOutputSchema("tab_call", output);
  assert.equal(output.error.code, "INPUT_INVALID");
  assert.match(output.error.message, /not a declared property/);
});

