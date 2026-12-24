/**
 * Reads: the network a page or a script reaches and through what, ME IDs, and
 * a transaction followed by its hash (pending, included, final, failed and not
 * found), driven by a scripted REST and a fake clock.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { eventAttribute, followTx, ME_TESTNET, readMeId, tierOf, waitForTx } from "../dist/index.js";
import { resolveNetwork } from "../dist/network.js";
import { failureReason, statusFromTxAnswer } from "../dist/tx.js";
import { ADDRESS, fails, inBlock, landedFetch, turn, value } from "./support.mjs";

const HASH = "AE774B0BE9B3C702CC84E55842E621F8D113B09E675BB39F6CC7770844A09E2B";

/* ---------------------------------------------------------------- the network */

/** Runs `check` as if this were a page at `href`. */
function onPage(href, check) {
  globalThis.document = {};
  globalThis.location = { href };
  try {
    return check();
  } finally {
    delete globalThis.document;
    delete globalThis.location;
  }
}

test("a script reaches both networks by name; a page needs a proxy for mainnet", async () => {
  const both = ["restUrl", "rpcUrl"];
  assert.equal((await value(resolveNetwork({ network: "mainnet" }, both))).network.chainId, "me-chain");
  await onPage("http://localhost:5173/shop", async () => {
    assert.equal((await value(resolveNetwork({ network: "testnet" }, both))).network.chainId, "mechain_400-1");
  });
  const refused = onPage("http://localhost:5173/shop", () => resolveNetwork({ network: "mainnet" }, both));
  await fails(refused, (error) => error.code === "needs_proxy" && /@trytabai\/me\/proxy/.test(error.hint));
  // Nobody named one.
  for (const asked of [readMeId(ADDRESS), followTx(HASH), waitForTx(HASH)]) await fails(asked, (error) => error.code === "bad_input" && /No network/.test(error.message));
});

test("a proxy is a path of the page's own site or a whole URL, and an endpoint of your own wins over it", async () => {
  const both = ["restUrl", "rpcUrl"];
  const urls = (config) => [config.rpcUrl, config.restUrl];
  const mounted = onPage("https://shop.example/cart?x=1", () => resolveNetwork({ network: "mainnet", proxy: "/api/me-chain/" }, both));
  assert.deepEqual(urls(await value(mounted)), ["https://shop.example/api/me-chain/rpc", "https://shop.example/api/me-chain/rest"]);
  const whole = resolveNetwork({ network: "mainnet", proxy: "https://shop.example/me", restUrl: "https://node.example" }, both);
  assert.deepEqual(urls(await value(whole)), ["https://shop.example/me/rpc", "https://node.example"]);
  await fails(resolveNetwork({ network: "mainnet", proxy: "/api/me-chain" }, both), (error) => error.code === "bad_input" && /whole URL/.test(error.hint));
  // One value serves both networks: Testnet answers pages itself, and a Mainnet proxy must never answer for it.
  const testnet = onPage("https://shop.example/", () => resolveNetwork({ network: "testnet", proxy: "/api/me-chain" }, both));
  assert.equal((await value(testnet)).restUrl, ME_TESTNET.restUrl);
  // With an endpoint of its own for all it needs, a page needs no proxy.
  const own = onPage("https://shop.example/", () => resolveNetwork({ network: "mainnet", restUrl: "https://node.example" }, ["restUrl"]));
  assert.equal((await value(own)).restUrl, "https://node.example");
  await fails(resolveNetwork({ network: "mainnet", restUrl: "ftp://node.example" }, both), (error) => error.code === "bad_input" && /http or https/.test(error.message));
});

/* ---------------------------------------------------------------- ME IDs */

const record = { did: "did:me:1", address: ADDRESS, status: "DID_STATUS_ACTIVE" };

test("no ME ID is an answer, and an outage never is", async () => {
  const answering = (status, body) => ({ network: "testnet", fetch: async () => ({ status, text: async () => JSON.stringify(body) }) });
  const none = answering(500, { code: 13, message: "codespace did code 111: did not found", details: [] });
  assert.equal(await value(readMeId(ADDRESS, none)), null);
  await fails(readMeId(ADDRESS, answering(200, { surprising: record })), (error) => error.code === "unknown_answer" && /Do not treat/.test(error.hint));
  await fails(readMeId("me1nope", none), (error) => error.code === "bad_input");
  await fails(onPage("https://shop.example/", () => readMeId(ADDRESS, { network: "mainnet" })), (error) => error.code === "needs_proxy");
});

test("a tier is 0 for no one, 1 for KYC level 1, and 2 from level 2", () => {
  assert.deepEqual([null, { active: false, kycLevel: 2 }, { active: true, kycLevel: 0 }, { active: true, kycLevel: 1 }, { active: true, kycLevel: 2 }, { active: true, kycLevel: 5 }].map(tierOf), [0, 0, 0, 1, 2, 2]);
});

/* ---------------------------------------------------------------- transactions */

function world({ appearsAfter, code = 0, log = "", tips = [101] }) {
  let clock = 0;
  let searches = 0;
  const left = [...tips];
  const answer = (path) => {
    if (path.startsWith("/cosmos/tx/v1beta1/txs?")) {
      searches += 1;
      assert.match(path, new RegExp(`tx.hash%3D'${HASH}'`));
      return { total: searches > appearsAfter ? "1" : "0", tx_responses: [] };
    }
    if (path === `/cosmos/tx/v1beta1/txs/${HASH}`) {
      return {
        tx_response: {
          txhash: HASH,
          height: "100",
          code,
          raw_log: log,
          gas_used: "165327",
          timestamp: "2026-12-11T03:06:27Z",
          events: [{ type: "wasm", attributes: [{ key: "found", value: "true" }, { key: "tier", value: "2" }] }],
        },
        tx: { auth_info: { fee: { granter: "me1granter" } } },
      };
    }
    if (path === "/cosmos/base/tendermint/v1beta1/blocks/latest") return { sdk_block: { header: { height: String(left.shift() ?? 101) } } };
    throw new Error(`unexpected ${path}`);
  };
  const fetch = async (url) => ({ status: 200, text: async () => JSON.stringify(answer(url.replace("https://rest.example", ""))) });
  return { network: "testnet", restUrl: "https://rest.example", fetch, now: () => clock, sleep: async (ms) => void (clock += ms) };
}

test("pending until seen, then included, then final once a later block lands", async () => {
  const updates = [];
  const last = await value(followTx(HASH.toLowerCase(), { ...world({ appearsAfter: 2, tips: [100, 100, 102] }), onUpdate: (status) => updates.push(status), intervalMs: 1000 }));
  assert.equal(last.phase, "final");
  assert.equal(last.height, 100);
  assert.equal(last.feeGranter, "me1granter");
  const phases = updates.map((status) => status.phase);
  assert.equal(phases[0], "pending");
  assert.equal(phases.at(-1), "final");
  assert.ok(phases.indexOf("included") > 0 && phases.indexOf("included") < phases.indexOf("final"));
});

test("a transaction in a block with a non-zero code is failed, with the contract's reason", async () => {
  const failing = { appearsAfter: 0, code: 5, log: "failed to execute message; message index: 0: owner is frozen: execute wasm contract failed" };
  const last = await value(followTx(HASH, world(failing)));
  assert.deepEqual([last.phase, last.reason], ["failed", "owner is frozen"]);
  await fails(waitForTx(HASH, world(failing)), (error) => error.code === "refused_by_chain" && /owner is frozen/.test(error.message) && error.txHash === HASH && /except the fee/.test(error.hint));
});

test("never seen within the timeout is not_found, with the hash kept and nothing sent again", async () => {
  const slow = () => ({ ...world({ appearsAfter: 1_000 }), timeoutMs: 10_000, intervalMs: 2_500 });
  assert.deepEqual(await value(followTx(HASH, slow())), { hash: HASH, phase: "not_found", checks: 5 });
  await fails(waitForTx(HASH, slow()), (error) => error.code === "not_in_block" && error.txHash === HASH && /Do not send it again/.test(error.hint));
});

test("a lookup that throws is retried, not reported as a failure", async () => {
  const options = world({ appearsAfter: 0 });
  let first = true;
  const fetch = async (url) => {
    if (first) {
      first = false;
      throw new Error("network down");
    }
    return options.fetch(url);
  };
  assert.equal((await value(followTx(HASH, { ...options, fetch }))).phase, "final");
});

test("waiting answers what the transaction did, stops when told to, and refuses what is not a hash", async () => {
  const landed = await value(waitForTx(`0x${HASH}`, world({ appearsAfter: 1 })));
  assert.deepEqual([landed.hash, landed.height, landed.gasUsed], [HASH, 100, "165327"]);
  assert.equal(eventAttribute(landed.events, "wasm", "tier"), "2");
  assert.equal(eventAttribute(landed.events, "wasm", "absent"), undefined);
  assert.equal(eventAttribute(landed.events, "wasm", "tier", () => false), undefined);
  assert.equal((await value(followTx(HASH, { ...world({ appearsAfter: 1_000 }), signal: { aborted: true } }))).phase, "pending");
  await fails(followTx("nope", world({ appearsAfter: 0 })), (error) => error.code === "bad_input");
});

test("a REST answer is read into a status, and anything else is not yet there", () => {
  assert.equal(statusFromTxAnswer(HASH, 404, { code: 5 }, 1), undefined);
  assert.equal(statusFromTxAnswer(HASH, 200, {}, 1), undefined);
  const read = (response) => statusFromTxAnswer(HASH, 200, { tx_response: response }, 1);
  const real = { txhash: HASH.toLowerCase(), height: "3", code: 0 };
  assert.equal(read(real)?.phase, "included");
  assert.equal(read({ ...real, code: 5 })?.phase, "failed");
  // Without a result code, or about another transaction, it says nothing about this one: never a success.
  for (const code of [undefined, null, "", "0", false]) assert.equal(read({ ...real, code }), undefined, `code ${JSON.stringify(code)}`);
  for (const txhash of [undefined, null, "", "AB".repeat(32)]) assert.equal(read({ ...real, txhash }), undefined, `txhash ${txhash}`);
  assert.equal(read(null), undefined);
});

test("an answer that is about another transaction, or gives no result, is waited out and never a success", async () => {
  for (const change of [{ txhash: "AB".repeat(32) }, { code: undefined }]) {
    const options = { ...world({ appearsAfter: 0 }), fetch: landedFetch(inBlock(HASH, [], change)), timeoutMs: 5_000 };
    await fails(waitForTx(HASH, options), (error) => error.code === "not_in_block" && error.txHash === HASH);
  }
});

test("what an app's own onUpdate throws is printed for its makers, and the transaction is followed to the end", async (t) => {
  const printed = t.mock.method(console, "error", () => undefined);
  for (const onUpdate of [() => { throw new Error("a bug in the page"); }, async () => { throw new Error("a bug in the page"); }]) {
    assert.equal((await value(followTx(HASH, { ...world({ appearsAfter: 1 }), onUpdate }))).phase, "final");
  }
  await turn();
  assert.ok(printed.mock.callCount() >= 2);
  assert.match(String(printed.mock.calls[0].arguments[0]), /a bug in the page/);
});

test("failure reasons are plain", () => {
  assert.equal(failureReason("failed to execute message; message index: 0: funds in umec: expected 5, got 4: execute wasm contract failed"), "funds in umec: expected 5, got 4");
  assert.equal(failureReason("insufficient funds: 3umec is smaller than 10000umec"), "the account does not hold enough to cover this");
  assert.equal(failureReason("out of gas in location: wasm"), "it ran out of gas");
  assert.equal(failureReason(""), "the network gave no reason");
});
