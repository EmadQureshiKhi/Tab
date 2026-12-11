/**
 * A live smoke test against the testnet probe's transactions. Read-only; it
 * sends nothing. Skipped unless TAB_LIVE_TESTNET=1:
 *
 *   pnpm --filter @tabai/indexer test:live
 *
 * The probe emits plain `wasm` events, not `wasm-tab_*` ones, so this proves
 * the transport: bounded searches by contract, positions, block times, height
 * queries and the websocket feed, and that nothing from a contract that does
 * not emit Tab events becomes a row.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { chainConfig, MeChainClient, openLiveFeed, smartQueryAtHeight, type BlockStamp } from "@tabai/chain";

import { readBatch } from "../../src/ingest.js";
import { CometChain } from "../../src/source.js";

const skip = process.env.TAB_LIVE_TESTNET === "1" ? false : "set TAB_LIVE_TESTNET=1 to run";

interface ProbeRecord {
  readonly contract: string;
  readonly txs: Record<string, { readonly hash: string; readonly height: number }>;
}

const record = JSON.parse(readFileSync(new URL("../../../../deploy/records/testnet-probe.json", import.meta.url), "utf8")) as ProbeRecord;

test("live testnet: the probe's transactions are found by bounded search, at their positions, and yield no Tab rows", { skip, timeout: 120_000 }, async () => {
  const config = chainConfig("testnet");
  assert.ok(config.ok);
  const client = await MeChainClient.connect(config.value);
  assert.ok(client.ok, client.ok ? "" : client.error.message);
  try {
    const executes = Object.entries(record.txs).filter(([name]) => name !== "store" && name !== "instantiate");
    const heights = executes.map(([, tx]) => tx.height);
    const from = Math.min(...heights);
    const to = Math.max(...heights);
    const chain = new CometChain(client.value.comet, { book: record.contract });

    const txs = await chain.contractTxs(record.contract, from, to);
    assert.ok(txs.ok, txs.ok ? "" : txs.error.message);
    const found = new Map(txs.value.map((tx) => [tx.hash, tx]));
    for (const [name, tx] of executes) {
      const hit = found.get(tx.hash);
      assert.ok(hit !== undefined, `${name} ${tx.hash} was not found`);
      assert.equal(hit.height, tx.height, name);
      assert.ok(hit.index >= 0);
      assert.ok(hit.events.some((event) => event.type === "wasm"));
    }

    const { batch, transactions } = await readBatch({ source: chain, state: chain, contracts: { book: record.contract } }, "live", from, to);
    assert.equal(transactions, executes.length);
    assert.equal(batch.rows.length, 0);

    const instantiated = record.txs["instantiate"]?.height ?? from;
    const before = await smartQueryAtHeight(client.value.comet, record.contract, { whois: { address: record.contract } }, instantiated - 1);
    assert.equal(before.ok ? "" : before.error.code, "CONTRACT_NOT_FOUND");
    const after = await smartQueryAtHeight<{ tier: number }>(client.value.comet, record.contract, { whois: { address: record.contract } }, to);
    assert.ok(after.ok, after.ok ? "" : after.error.message);

    const times = await chain.blockTimes(from, from + 2);
    assert.ok(times.ok);
    assert.ok((times.value.get(from + 1) ?? 0) > (times.value.get(from) ?? Infinity) - 1);
  } finally {
    client.value.disconnect();
  }
});

test("live testnet: the websocket feed delivers new blocks", { skip, timeout: 60_000 }, async () => {
  const config = chainConfig("testnet");
  assert.ok(config.ok);
  const blocks: BlockStamp[] = [];
  let failure: Error | null = null;
  const feed = await openLiveFeed(config.value.rpcUrl, [record.contract], {
    onBlock: (block) => blocks.push(block),
    onTx: () => {},
    onError: (error) => {
      failure = error;
    },
  });
  assert.ok(feed.ok, feed.ok ? "" : feed.error.message);
  try {
    const deadline = Date.now() + 40_000;
    while (blocks.length < 2 && Date.now() < deadline && failure === null) await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(failure, null);
    assert.ok(blocks.length >= 2, `only ${blocks.length} blocks arrived`);
    assert.equal((blocks[1] as BlockStamp).height, (blocks[0] as BlockStamp).height + 1);
  } finally {
    feed.value.close();
  }
});
