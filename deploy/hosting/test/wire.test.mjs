import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { serviceUrls, variables } from "../vercel.mjs";
import { wirePlan } from "../wire.mjs";

const live = JSON.parse(readFileSync(new URL("../config.json", import.meta.url), "utf8"));
/** With the mainnet writers disabled and enabled. */
const before = { ...live, mainnet: { ...live.mainnet, writers: false } };
const after = { ...live, mainnet: { ...live.mainnet, writers: true } };

const A = "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z";
const B = "me1pnt3azljgwg2jndcnahx7u2w5w958gu3yzuayhs2rwe7zaj873pq7vt4gl";
const C = "me1awf7h3ej4tfuwacta3yl8gduvut7j7kyz05e858mp32kvy7vyyjqfr0746";
const D = "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m";

function inRecords(files, check) {
  const dir = mkdtempSync(join(tmpdir(), "tab-wire-"));
  try {
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), JSON.stringify(body));
    check(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("with only the probe recorded, nothing on the back end is configured but the AI service", () => {
  inRecords({ "testnet-probe.json": { contract: A, txs: { instantiate: { contract: A, height: 9 } } } }, (dir) => {
    const plan = wirePlan(dir, before);
    assert.deepEqual(plan.missing, ["tab-registry", "tab-bond", "tab-book", "tab-rounds"]);
    assert.equal(plan.ready["tab-ai"].ok, true);
    assert.equal(plan.ready["tab-gateway"].ok, false);
  });
});

test("a full contracts record configures every service and gives the start height", () => {
  inRecords(
    {
      "testnet-contracts.json": {
        "tab-registry": { address: A, height: 30 },
        "tab-bond": { address: B, height: 31 },
        "tab-book": { address: C, height: 29 },
        "tab-rounds": { address: D, height: 32 },
      },
    },
    (dir) => {
      const plan = wirePlan(dir, before);
      assert.deepEqual(plan.missing, []);
      assert.deepEqual(plan.problems, []);
      assert.equal(plan.startHeight, 29);
      // Every testnet service; the mainnet indexer waits for the mainnet records.
      for (const [service, state] of Object.entries(plan.ready)) assert.equal(state.ok, service !== "tab-indexer-mainnet", service);
      assert.equal(plan.mainnetStartHeight, undefined);
    },
  );
});

test("the mainnet records and launch record configure the mainnet indexer from the launch's first deploy transaction", () => {
  inRecords(
    {
      "testnet-contracts.json": { "tab-registry": { address: A, height: 30 }, "tab-bond": { address: B, height: 31 }, "tab-book": { address: C, height: 29 }, "tab-rounds": { address: D, height: 32 } },
      "mainnet-contracts.json": { contracts: { "tab-registry": { address: A, height: 112 }, "tab-bond": { address: B, height: 113 }, "tab-book": { address: C, height: 114 }, "tab-rounds": { address: D, height: 111 } } },
      "mainnet-launch.json": { txs: { "deploy: fund stewards": { height: 100 }, "deploy: store tab-book": { height: 104 }, "round: create round": { height: 50 } } },
    },
    (dir) => {
      const plan = wirePlan(dir, before);
      assert.deepEqual(plan.problems, []);
      assert.equal(plan.mainnetStartHeight, 100);
      for (const [service, state] of Object.entries(plan.ready)) assert.equal(state.ok, true, service);
      // The writers are not part of the plan until enabled.
      assert.equal(plan.ready["tab-gateway-mainnet"], undefined);
      assert.equal(plan.ready["tab-keeper-mainnet"], undefined);
      // Once enabled, both writers are configured from the same records.
      const enabled = wirePlan(dir, after);
      assert.deepEqual(enabled.problems, []);
      assert.equal(enabled.ready["tab-gateway-mainnet"]?.ok, true, JSON.stringify(enabled.ready["tab-gateway-mainnet"]));
      assert.equal(enabled.ready["tab-keeper-mainnet"]?.ok, true, JSON.stringify(enabled.ready["tab-keeper-mainnet"]));
    },
  );
});

test("a full record without heights is a problem, not a guessed start", () => {
  inRecords({ "testnet-contracts.json": { "tab-registry": A, "tab-bond": B, "tab-book": C, "tab-rounds": D } }, (dir) => {
    const plan = wirePlan(dir, before);
    assert.equal(plan.startHeight, undefined);
    assert.match(plan.problems.join("\n"), /start height is unknown/);
  });
});

test("the web app gets every recorded address under its NEXT_PUBLIC name, each network's AI service, the gateway's service directory and the indexer; the docs get only the URLs", () => {
  const vars = variables({
    appUrl: "https://app",
    docsUrl: "https://docs",
    aiUrls: { testnet: "https://ai", mainnet: "https://ai-mainnet" },
    gatewayUrls: { testnet: "https://gateway" },
    indexerUrls: { testnet: "https://indexer", mainnet: "https://indexer-mainnet" },
    contracts: { probe: { address: A }, "tab-book": { address: C }, "tab-vault": { address: D } },
    network: "testnet",
  });
  assert.deepEqual(vars.app, [
    ["ME_CHAIN_ID", "mechain_400-1"],
    ["NEXT_PUBLIC_APP_URL", "https://app"],
    ["NEXT_PUBLIC_DOCS_URL", "https://docs"],
    ["NEXT_PUBLIC_AI_URL_TESTNET", "https://ai"],
    ["NEXT_PUBLIC_AI_URL_MAINNET", "https://ai-mainnet"],
    ["NEXT_PUBLIC_SERVICE_DIRECTORY_TESTNET", "https://gateway/services"],
    ["NEXT_PUBLIC_INDEXER_URL_TESTNET", "https://indexer"],
    ["NEXT_PUBLIC_INDEXER_URL_MAINNET", "https://indexer-mainnet"],
    ["NEXT_PUBLIC_TAB_PROBE_TESTNET", A],
    ["NEXT_PUBLIC_TAB_BOOK_TESTNET", C],
    ["NEXT_PUBLIC_TAB_VAULT_TESTNET", D],
  ]);
  assert.deepEqual(vars.docs, [
    ["NEXT_PUBLIC_APP_URL", "https://app"],
    ["NEXT_PUBLIC_DOCS_URL", "https://docs"],
  ]);
});

test("the mainnet records wire tab-ai-mainnet and never the testnet services; a mainnet disagreement stops the wiring", () => {
  const testnet = { "testnet-contracts.json": { "tab-registry": { address: A, height: 30 }, "tab-bond": { address: B, height: 31 }, "tab-book": { address: C, height: 29 }, "tab-rounds": { address: D, height: 32 } } };
  inRecords({ ...testnet, "mainnet-tab-book.json": { contract: B }, "mainnet-tab-rounds.json": { contract: C } }, (dir) => {
    const plan = wirePlan(dir, before);
    assert.deepEqual(plan.problems, []);
    assert.deepEqual(Object.keys(plan.mainnetContracts), ["tab-book", "tab-rounds"]);
    assert.equal(plan.contracts["tab-book"].address, C);
    assert.equal(plan.ready["tab-ai-mainnet"].ok, true);
  });
  inRecords({ ...testnet, "mainnet-tab-book.json": { contract: B }, "mainnet-contracts.json": { "tab-book": { address: C } } }, (dir) => {
    assert.match(wirePlan(dir).problems.join("\n"), /^mainnet: tab-book has 2 addresses/m);
  });
});

test("the app gets each network's indexer and AI service; the mainnet service directory only once the mainnet writers are enabled", () => {
  const urls = { "tab-ai": "https://ai", "tab-ai-mainnet": "https://ai-m", "tab-indexer": "https://ix", "tab-indexer-mainnet": "https://ix-m", "tab-gateway": "https://gw", "tab-gateway-mainnet": "https://gw-m" };
  const config = { mainnet: { writers: false } };
  assert.deepEqual(serviceUrls(urls, config), {
    aiUrls: { testnet: "https://ai", mainnet: "https://ai-m" },
    gatewayUrls: { testnet: "https://gw" },
    indexerUrls: { testnet: "https://ix", mainnet: "https://ix-m" },
  });
  assert.deepEqual(serviceUrls(urls, { mainnet: { writers: true } }).gatewayUrls, { testnet: "https://gw", mainnet: "https://gw-m" });
  const vars = variables({ appUrl: "https://app", docsUrl: "https://docs", ...serviceUrls(urls, config), contracts: {}, network: "testnet" });
  const app = Object.fromEntries(vars.app);
  assert.equal(app.NEXT_PUBLIC_INDEXER_URL_MAINNET, "https://ix-m");
  assert.equal(app.NEXT_PUBLIC_SERVICE_DIRECTORY_MAINNET, undefined);
});
