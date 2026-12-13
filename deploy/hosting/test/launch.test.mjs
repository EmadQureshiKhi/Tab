import assert from "node:assert/strict";
import { test } from "node:test";

import { APPS, listenPort, missingConfig, stubBody, stubHandler } from "../run/launch.mjs";

const BOOK = "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z";

test("the gateway needs both contracts and one form of the operator key", () => {
  assert.deepEqual(missingConfig(APPS.gateway, {}), [
    "TAB_BOOK_ADDRESS",
    "TAB_REGISTRY_ADDRESS",
    "GATEWAY_OPERATOR_MNEMONIC or GATEWAY_OPERATOR_MNEMONIC_FILE or GATEWAY_OPERATOR_PRIVATE_KEY",
  ]);
  assert.deepEqual(missingConfig(APPS.gateway, { TAB_BOOK_ADDRESS: BOOK, TAB_REGISTRY_ADDRESS: BOOK, GATEWAY_OPERATOR_PRIVATE_KEY: "set" }), []);
});

test("a blank value counts as missing", () => {
  assert.deepEqual(missingConfig(APPS.keeper, { TAB_BOOK_ADDRESS: "   ", INDEXER_API_URL: "https://indexer" }), ["TAB_BOOK_ADDRESS"]);
});

test("the indexer needs a database, a start height and any one contract", () => {
  assert.equal(missingConfig(APPS.indexer, { DATABASE_URL: "postgres:///tab" }).length, 2);
  assert.deepEqual(missingConfig(APPS.indexer, { DATABASE_URL: "postgres:///tab", INDEXER_START_HEIGHT: "5", TAB_ROUNDS_ADDRESS: BOOK }), []);
});

test("the AI service and Tab's services need nothing to start", () => {
  assert.deepEqual(missingConfig(APPS.ai, {}), []);
  assert.deepEqual(missingConfig(APPS.services, {}), []);
});

test("the stub takes the service's own port, then the platform's, then the default", () => {
  assert.equal(listenPort(APPS.keeper, { KEEPER_PORT: "44031", PORT: "8080" }), 44031);
  assert.equal(listenPort(APPS.keeper, { PORT: "8080" }), 8080);
  assert.equal(listenPort(APPS.keeper, { KEEPER_PORT: "not a port" }), 44030);
  assert.equal(listenPort(APPS.services, {}), 44011);
});

test("the stub answers 503 with what is missing, and never a value", () => {
  const sent = {};
  const response = {
    writeHead: (status, headers) => Object.assign(sent, { status, headers }),
    end: (body) => Object.assign(sent, { body: JSON.parse(body) }),
  };
  stubHandler(APPS.gateway, { status: "not_configured", missing: ["TAB_BOOK_ADDRESS"] })({ url: "/healthz" }, response);
  assert.equal(sent.status, 503);
  assert.equal(sent.headers["cache-control"], "no-store");
  assert.deepEqual(sent.body, {
    service: "tab-gateway",
    status: "not_configured",
    missing: ["TAB_BOOK_ADDRESS"],
    message: "tab-gateway is not configured yet: set TAB_BOOK_ADDRESS",
  });
});

test("a refused configuration shows the service's own last lines", () => {
  const body = stubBody(APPS.indexer, { status: "config_invalid", lines: ["indexer: TAB_BOOK_ADDRESS must be a bech32 me1... contract address"] });
  assert.equal(body.status, "config_invalid");
  assert.deepEqual(body.lines, ["indexer: TAB_BOOK_ADDRESS must be a bech32 me1... contract address"]);
});
