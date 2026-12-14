import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { indexerStartHeight, launchStartHeight, readRecords, startHeight } from "../lib/records.mjs";

const A = "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z";
const B = "me1pnt3azljgwg2jndcnahx7u2w5w958gu3yzuayhs2rwe7zaj873pq7vt4gl";
const C = "me1awf7h3ej4tfuwacta3yl8gduvut7j7kyz05e858mp32kvy7vyyjqfr0746";
const D = "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m";
const E = "me1u5m687jhwtzn7aul2frcayh9nesxnunpxe6ame";

function withRecords(files, check) {
  const dir = mkdtempSync(join(tmpdir(), "tab-records-"));
  try {
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), JSON.stringify(body));
    check(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a missing folder means no contracts, not an error", () => {
  assert.deepEqual(readRecords("/nonexistent/records", "testnet"), { contracts: {}, problems: [] });
});

test("per-contract records give the address and instantiate height, and skip superseded ones", () => {
  withRecords(
    {
      "testnet-probe.json": { contract: A, txs: { instantiate: { height: 5818913, contract: A } }, superseded: [{ contract: B }] },
      "testnet-tab-book.json": { txs: { instantiate: { contract: C, height: "100" } } },
      "mainnet-probe.json": { contract: D },
      "testnet-did-check.json": { address: E },
    },
    (dir) => {
      const { contracts, problems } = readRecords(dir, "testnet");
      assert.deepEqual(problems, []);
      assert.deepEqual(contracts, { "tab-book": { address: C, height: 100 }, probe: { address: A, height: 5818913 } });
    },
  );
});

test("a combined contracts record is searched by every spelling of each kind", () => {
  withRecords(
    {
      "testnet-contracts.json": {
        contracts: {
          tab_registry: { address: A, instantiate_height: 50 },
          tabBond: { contract: B, txs: { instantiate: { height: 51 } } },
          "tab-book": { address: C, height: 52 },
          rounds: D,
        },
        curation: { multisig: E },
      },
    },
    (dir) => {
      const { contracts, problems } = readRecords(dir, "testnet");
      assert.deepEqual(problems, []);
      assert.equal(contracts["tab-registry"].address, A);
      assert.equal(contracts["tab-bond"].address, B);
      assert.equal(contracts["tab-book"].address, C);
      assert.equal(contracts["tab-rounds"].address, D);
      assert.equal(contracts["tab-rounds"].height, undefined);
      assert.equal(startHeight(contracts), undefined, "a core contract without a height leaves the start height unknown");
    },
  );
});

test("two addresses for one kind is reported, never guessed", () => {
  withRecords({ "testnet-tab-book.json": { contract: A }, "testnet-contracts.json": { "tab-book": { address: B } } }, (dir) => {
    const { contracts, problems } = readRecords(dir, "testnet");
    assert.equal(contracts["tab-book"], undefined);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /tab-book has 2 addresses/);
  });
});

test("the start height is the lowest core instantiate height and ignores the probe", () => {
  const contracts = {
    "tab-registry": { address: A, height: 70 },
    "tab-bond": { address: B, height: 71 },
    "tab-book": { address: C, height: 69 },
    "tab-rounds": { address: D, height: 72 },
    probe: { address: E, height: 3 },
  };
  assert.equal(startHeight(contracts), 69);
  assert.equal(startHeight({ probe: { address: E, height: 3 } }), undefined);
});

test("the launch record's first deploy transaction is the mainnet indexer's start; without one, the lowest core instantiate height", () => {
  withRecords(
    {
      "mainnet-launch.json": {
        txs: {
          "deploy: fund stewards": { height: 16562239 },
          "deploy: instantiate tab-book": { height: 16562253 },
          // Later batches never lower the start.
          "round: create round": { height: 16563913 },
          "owner: register": { height: 1 },
        },
      },
    },
    (dir) => {
      assert.equal(launchStartHeight(dir, "mainnet"), 16562239);
      assert.equal(launchStartHeight(dir, "testnet"), undefined);
      const contracts = { "tab-registry": { address: A, height: 30 }, "tab-bond": { address: B, height: 31 }, "tab-book": { address: C, height: 29 }, "tab-rounds": { address: D, height: 32 } };
      assert.equal(indexerStartHeight(dir, "mainnet", contracts), 16562239);
      assert.equal(indexerStartHeight(dir, "testnet", contracts), 29);
    },
  );
  withRecords({ "mainnet-launch.json": { txs: { "deploy: fund stewards": { height: "x" } } } }, (dir) => assert.equal(launchStartHeight(dir, "mainnet"), undefined));
  withRecords({ "mainnet-launch.json": "not an object" }, (dir) => assert.equal(launchStartHeight(dir, "mainnet"), undefined));
});

test("the real mainnet launch record starts the mainnet indexer at the deploy batch's first transaction", () => {
  const dir = new URL("../../records/", import.meta.url).pathname;
  assert.equal(launchStartHeight(dir, "mainnet"), 16562239);
});
