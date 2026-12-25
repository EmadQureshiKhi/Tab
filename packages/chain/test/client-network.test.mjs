import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";

import { fromBase64, fromHex, toUtf8 } from "@cosmjs/encoding";
import { BinaryWriter } from "cosmjs-types/binary";
import { ME_MAINNET, ME_TESTNET } from "@tabai/shared";

import {
  accountLink,
  chainConfig,
  chainConfigFromEnv,
  isTransientError,
  isTransientStatus,
  MeChainClient,
  normaliseBaseUrl,
  restGet,
  txLink,
  withReadRetry,
} from "../dist/index.js";

const accounts = JSON.parse(readFileSync(new URL("./fixtures/accounts.json", import.meta.url), "utf8")).accounts;
const value = (result) => {
  assert.ok(result.ok, result.ok ? "" : result.error.message);
  return result.value;
};

test("networks resolve by key, chain id or object, with checked overrides", () => {
  assert.equal(value(chainConfig("testnet")).network, ME_TESTNET);
  assert.equal(value(chainConfig("me-chain")).network, ME_MAINNET);
  assert.equal(value(chainConfig(ME_MAINNET)).rpcUrl, "http://118.175.0.247:16657");
  const proxied = value(chainConfig("mainnet", { rpcUrl: "https://tab.example/api/rpc/", restUrl: " https://tab.example/api/rest " }));
  assert.equal(proxied.rpcUrl, "https://tab.example/api/rpc");
  assert.equal(proxied.restUrl, "https://tab.example/api/rest");
  assert.equal(value(chainConfig("testnet", { rpcUrl: "" })).rpcUrl, ME_TESTNET.rpcUrl);
  assert.equal(chainConfig("otherchain-1").ok, false);
  assert.equal(chainConfig("testnet", { rpcUrl: "ftp://x" }).ok, false);
  assert.equal(chainConfig("testnet", { restUrl: "not a url" }).ok, false);
  assert.equal(normaliseBaseUrl("https://x.example/a?b=1", "u").ok, false);
});

test("the environment picks the network and overrides", () => {
  assert.equal(value(chainConfigFromEnv({})).network.chainId, "mechain_400-1");
  const env = value(chainConfigFromEnv({ ME_CHAIN_ID: "me-chain", ME_REST_URL: "https://proxy.example/rest" }));
  assert.equal(env.network.chainId, "me-chain");
  assert.equal(env.restUrl, "https://proxy.example/rest");
  assert.equal(env.rpcUrl, ME_MAINNET.rpcUrl);
});

test("explorer links use the routes both explorers serve", () => {
  assert.equal(
    txLink(ME_TESTNET, "a891c4c959ff5517c49993559955435f9dd44d05ec04d6219839103b351ec6f5"),
    "https://www.explorer-testnet.me/en-US/transactions/A891C4C959FF5517C49993559955435F9DD44D05EC04D6219839103B351EC6F5",
  );
  assert.equal(
    accountLink(ME_MAINNET, "me1huzrlzkku2x9dm7pujrwluj23j27c3uzqk7u5d"),
    "https://explorer.mec.me/en-US/accountDetails/me1huzrlzkku2x9dm7pujrwluj23j27c3uzqk7u5d",
  );
});

test("reads retry transport failures with doubling delays, and never retry an answer", async () => {
  const delays = [];
  const sleep = async (ms) => void delays.push(ms);
  let calls = 0;
  const answer = await withReadRetry(async () => {
    calls += 1;
    if (calls < 3) throw new TypeError("fetch failed");
    return "ok";
  }, { sleep });
  assert.equal(answer, "ok");
  assert.deepEqual(delays, [400, 800]);

  await assert.rejects(withReadRetry(async () => { throw new Error("Query failed with (18): nope"); }, { sleep }), /nope/);
  assert.equal(delays.length, 2, "an answer is not retried");

  let attempts = 0;
  await assert.rejects(
    withReadRetry(async () => { attempts += 1; throw new Error("ECONNRESET"); }, { sleep, attempts: 3, baseDelayMs: 1000, maxDelayMs: 1500 }),
    /ECONNRESET/,
  );
  assert.equal(attempts, 3);
  assert.deepEqual(delays.slice(2), [1000, 1500]);
});

test("transient errors and statuses", () => {
  for (const status of [408, 425, 429, 500, 502, 503, 599]) assert.equal(isTransientStatus(status), true, String(status));
  for (const status of [200, 400, 404, 600]) assert.equal(isTransientStatus(status), false, String(status));
  assert.equal(isTransientError({ status: 503 }), true);
  assert.equal(isTransientError({ status: 404 }), false);
  assert.equal(isTransientError(new Error("Bad status on response: 502")), true);
  assert.equal(isTransientError(new Error("socket hang up")), true);
  assert.equal(isTransientError(new Error("The operation was aborted due to timeout")), true);
  assert.equal(isTransientError(new Error("account not found")), false);
  assert.equal(isTransientError("ETIMEDOUT"), true);
});

test("REST: a JSON error body is an answer, a bare 5xx is retried, and a non-JSON 200 is returned as text", async () => {
  const replies = [
    { status: 503, body: "busy" },
    { status: 500, body: JSON.stringify({ code: 2, message: "codespace did code 111: DID not found" }) },
    { status: 200, body: "plain text" },
  ];
  const urls = [];
  const fetch = async (url) => {
    urls.push(url);
    const next = replies.shift();
    return { status: next.status, text: async () => next.body };
  };
  const config = value(chainConfig("testnet", { fetch }));
  const answer = await restGet(config, "/metaearth/did/did?address=x", { retry: { sleep: async () => {} } });
  assert.equal(answer.status, 500);
  assert.equal(answer.body.code, 2);
  assert.equal(urls.length, 2);
  assert.deepEqual(await restGet(config, "/x"), { status: 200, body: "plain text" });
  const sent = [];
  const past = { ...config, fetch: async (_url, init) => (sent.push(init.headers), new Response("{}")) };
  await restGet(past, "/x", { height: 6019509 });
  await restGet(past, "/x");
  assert.deepEqual(sent, [{ accept: "application/json", "x-cosmos-block-height": "6019509" }, { accept: "application/json" }]);
  const jsonBusy = value(chainConfig("testnet", { fetch: async () => ({ status: 503, text: async () => "{}" }) }));
  await assert.rejects(restGet(jsonBusy, "/x", { retry: { attempts: 2, sleep: async () => {} } }), /answered 503/);
});

// ---------------------------------------------------------------- the read client over a fake CometBFT client

const smartResponse = (json) => new BinaryWriter().uint32(10).bytes(toUtf8(JSON.stringify(json))).finish();

function fakeComet({ network = "mechain_400-1", abci = {}, txs = new Map(), statusError } = {}) {
  const queries = [];
  return {
    queries,
    disconnected: false,
    status: async () => {
      if (statusError) throw statusError;
      return { nodeInfo: { network }, syncInfo: { latestBlockHeight: 5_818_407 } };
    },
    abciQuery: async ({ path, data }) => {
      queries.push(path);
      const handler = abci[path];
      if (handler === undefined) return { code: 6, log: `unknown path ${path}`, value: new Uint8Array(), height: 1 };
      return { code: 0, height: 1, ...handler(data) };
    },
    tx: async ({ hash }) => {
      const key = Buffer.from(hash).toString("hex").toUpperCase();
      const found = txs.get(key);
      if (found === undefined) throw new Error(`tx (${key}) not found`);
      if (found instanceof Error) throw found;
      return found;
    },
    txSearch: async ({ query }) => ({ txs: [...txs.values()].filter((tx) => !(tx instanceof Error) && query.includes("ok")), totalCount: 1 }),
    broadcastTxSync: async () => ({ code: 0, hash: new Uint8Array() }),
    disconnect() {
      this.disconnected = true;
    },
  };
}

const testnet = value(chainConfig("testnet"));

test("fromComet refuses a node that serves another chain", async () => {
  const comet = fakeComet({ network: "me-chain" });
  const refused = await MeChainClient.fromComet(testnet, comet);
  assert.equal(refused.ok, false);
  assert.match(refused.error.message, /serves me-chain/);
  assert.equal(comet.disconnected, true);
  assert.ok((await MeChainClient.fromComet(testnet, fakeComet({ network: "me-chain" }), { checkChainId: false })).ok);
  const down = await MeChainClient.fromComet(testnet, fakeComet({ statusError: new Error("not json") }), { retry: { attempts: 1 } });
  assert.equal(down.error.code, "READ_FAILED");
});

test("connecting asks a node for its status once, and a raw read is one question", async (t) => {
  const asked = [];
  let node = { network: "mechain_400-1", version: "0.37.5" };
  const empty = "0".repeat(64);
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    const { id, method, params } = JSON.parse(body);
    asked.push(params.path ?? method);
    const result =
      method === "status"
        ? {
            node_info: { id: "de03ac9fa04bbee305ed3c025996cfbf34801a9e", listen_addr: "tcp://0.0.0.0:26656", channels: "40", moniker: "node", other: {}, protocol_version: { p2p: "8", block: "11", app: "0" }, ...node },
            sync_info: { latest_block_hash: empty, latest_app_hash: empty, latest_block_height: "9", latest_block_time: "2026-12-24T17:14:09Z", catching_up: false },
            validator_info: { address: empty.slice(24), pub_key: { type: "tendermint/PubKeyEd25519", value: "EiCoDD5eIFFPfh5DqpBnUr8PzaovVWmNB57XO+pLpnc=" }, voting_power: "0" },
          }
        : { response: { code: 0, log: "", value: Buffer.from([10, 2, 104, 105]).toString("base64"), height: "9", index: "0" } };
    response.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const config = value(chainConfig("testnet", { rpcUrl: `http://127.0.0.1:${server.address().port}` }));

  for (const version of ["0.37.5", "0.38.12", "1.0.1"]) {
    node = { ...node, version };
    asked.length = 0;
    const chain = value(await MeChainClient.connect(config));
    assert.deepEqual(asked, ["status"], version);
    assert.equal(value(await chain.getHeight()), 9);
  }
  const chain = value(await MeChainClient.connect(config));
  asked.length = 0;
  assert.deepEqual([...value(await chain.rawQuery("me1awf7h3ej4tfuwacta3yl8gduvut7j7kyz05e858mp32kvy7vyyjqfr0746", toUtf8("contract_info")))], [104, 105]);
  assert.deepEqual(asked, ["/cosmwasm.wasm.v1.Query/RawContractState"]);

  node = { network: "me-chain", version: "0.37.5" };
  assert.match((await MeChainClient.connect(config)).error.message, /serves me-chain, not mechain_400-1/);
  assert.ok((await MeChainClient.connect(config, { checkChainId: false })).ok);
});

test("a node that takes a call and never answers holds nobody up: the call ends and is made again", async (t) => {
  let silent = 0;
  let asked = 0;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    asked += 1;
    if (silent > 0) return void (silent -= 1);
    response.setHeader("content-type", "application/json");
    const { id } = JSON.parse(body);
    response.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: "Internal error", data: "read far enough" } }));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => (server.closeAllConnections(), server.close()));
  const config = value(chainConfig("testnet", { rpcUrl: `http://127.0.0.1:${server.address().port}` }));
  const retry = { attempts: 2, baseDelayMs: 1 };
  silent = 1;
  assert.match(JSON.stringify((await MeChainClient.connect(config, { rpcTimeoutMs: 3_000, retry })).error), /read far enough/, "the second try had its answer");
  assert.equal(asked, 2);
  silent = 9;
  const began = Date.now();
  const refused = await MeChainClient.connect(config, { rpcTimeoutMs: 100, retry });
  assert.deepEqual([refused.ok, refused.error.retryable, asked], [false, true, 4]);
  assert.ok(Date.now() - began < 10_000);
});

test("accounts are read through the ME parser, EVM style included; a missing one is null", async () => {
  const evm = accounts[0];
  const comet = fakeComet({
    abci: {
      "/cosmos.auth.v1beta1.Query/Account": (data) =>
        new TextDecoder().decode(data).includes(evm.address)
          ? { value: fromBase64(evm.response_base64) }
          : { code: 22, log: "rpc error: code = NotFound desc = account me1x not found: key not found" },
    },
  });
  const chain = value(await MeChainClient.fromComet(testnet, comet));
  const account = value(await chain.getAccount(evm.address));
  assert.equal(account.pubkey.type, "os/PubKeyEthSecp256k1");
  assert.equal(account.sequence, evm.sequence);
  assert.equal(value(await chain.getAccount(accounts[1].address)), null);
  assert.equal((await chain.getAccount("nope")).error.code, "INVALID_INPUT");
  chain.disconnect();
  assert.equal(comet.disconnected, true);
});

test("smart queries: the answer, a contract refusal (not retried) and a transport failure", async () => {
  let calls = 0;
  const comet = fakeComet({
    abci: {
      "/cosmwasm.wasm.v1.Query/SmartContractState": (data) => {
        calls += 1;
        const text = new TextDecoder().decode(data);
        if (text.includes("whoami")) return { value: smartResponse({ tier: 2 }) };
        // The three answers wasmd 0.43 gives, verbatim from testnet.
        if (text.includes("nope")) {
          return { code: 6, log: "address me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m: no such contract: unknown request" };
        }
        if (text.includes("gas")) return { code: 11, log: "out of gas in location: wasm contract; gasWanted: 3000000: out of gas" };
        return {
          code: 6,
          log: "Error parsing into type tab_probe::msg::QueryMsg: unknown variant `agent`, expected `whois` or `did_raw`: query wasm contract failed: unknown request",
        };
      },
    },
  });
  const chain = value(await MeChainClient.fromComet(testnet, comet));
  const contract = "me1awf7h3ej4tfuwacta3yl8gduvut7j7kyz05e858mp32kvy7vyyjqfr0746";
  assert.deepEqual(value(await chain.smartQuery(contract, { whoami: {} })), { tier: 2 });
  assert.deepEqual(await chain.queryContractSmart(contract, { whoami: {} }), { tier: 2 });
  const before = calls;
  const refused = await chain.smartQuery(contract, { agent: {} });
  assert.equal(refused.error.code, "CONTRACT_ERROR");
  assert.equal(
    refused.error.details.contractMessage,
    "Error parsing into type tab_probe::msg::QueryMsg: unknown variant `agent`, expected `whois` or `did_raw`",
  );
  assert.equal(calls - before, 1, "an answer is never retried");
  const missing = await chain.smartQuery(contract, { nope: {} });
  assert.equal(missing.error.code, "CONTRACT_NOT_FOUND");
  assert.equal(missing.error.category, "NOT_FOUND");
  const other = await chain.smartQuery(contract, { gas: {} });
  assert.equal(other.error.code, "QUERY_FAILED");
  assert.equal(other.error.category, "UPSTREAM");
  await assert.rejects(chain.queryContractSmart(contract, { agent: {} }), (error) => error.name === "ChainError");
  assert.equal((await chain.smartQuery("nope", {})).error.code, "INVALID_INPUT");
});

test("a query of one height waits for a node that is not there yet, and never reads another height", async () => {
  let head = 98;
  const asked = [];
  const comet = fakeComet({});
  comet.abciQuery = async ({ height }) => {
    asked.push(height);
    head += 1;
    // Verbatim from testnet.
    if (height > head) return { code: 26, log: "cannot query with height in the future; please provide a valid height: invalid height", value: new Uint8Array() };
    return { code: 0, value: smartResponse({ at: height }) };
  };
  const waits = [];
  const chain = value(await MeChainClient.fromComet(testnet, comet, { retry: { sleep: async (ms) => void waits.push(ms) } }));
  const contract = "me1awf7h3ej4tfuwacta3yl8gduvut7j7kyz05e858mp32kvy7vyyjqfr0746";
  assert.deepEqual(value(await chain.smartQueryAt(contract, { config: {} }, 100)), { at: 100 });
  assert.deepEqual(asked, [100, 100]);
  assert.deepEqual(waits, [1_000]);
  head = 0;
  assert.equal((await chain.smartQueryAt(contract, { config: {} }, 1_000)).error.code, "QUERY_FAILED", "and gives up on one that is far behind");
});

test("balances, heights and simulations", async () => {
  const comet = fakeComet({
    abci: {
      "/cosmos.bank.v1beta1.Query/Balance": () => ({
        value: new BinaryWriter().uint32(10).fork().uint32(10).string("umec").uint32(18).string("990000").ldelim().finish(),
      }),
      "/cosmos.tx.v1beta1.Service/Simulate": (data) =>
        data.length === 3
          ? { code: 6, log: "rpc error: code = Unknown desc = failed to execute message; message index: 0: nope: execute wasm contract failed" }
          : { value: new BinaryWriter().uint32(10).fork().uint32(8).uint64(0n).uint32(16).uint64(165_270n).ldelim().finish() },
    },
  });
  const chain = value(await MeChainClient.fromComet(testnet, comet));
  assert.equal(value(await chain.getBalance(accounts[0].address, "umec")), 990_000n);
  assert.equal((await chain.getBalance("nope", "umec")).ok, false);
  assert.equal(value(await chain.getHeight()), 5_818_407);
  assert.equal(value(await chain.simulate(new Uint8Array([1, 2, 3, 4]))), 165_270n);
  const refused = await chain.simulate(new Uint8Array([9]));
  assert.equal(refused.error.code, "CONTRACT_ERROR");
  assert.equal(refused.error.details.stage, "simulate");
  const empty = fakeComet({ abci: { "/cosmos.tx.v1beta1.Service/Simulate": () => ({ value: new Uint8Array() }) } });
  assert.equal((await value(await MeChainClient.fromComet(testnet, empty)).simulate(new Uint8Array([1]))).error.code, "MALFORMED_RESPONSE");
});

test("transactions by hash: found, not yet, and a failing read", async () => {
  const hash = "A891C4C959FF5517C49993559955435F9DD44D05EC04D6219839103B351EC6F5";
  const txs = new Map([
    [hash, { hash: fromHex(hash), height: 5_818_299, tx: new Uint8Array([1]), result: { code: 0, events: [{ type: "wasm", attributes: [] }], gasWanted: 339_259n, gasUsed: 196_588n } }],
  ]);
  const chain = value(await MeChainClient.fromComet(testnet, fakeComet({ txs })));
  const found = value(await chain.getTx(hash.toLowerCase()));
  assert.equal(found.hash, hash);
  assert.equal(found.gasUsed, 196_588n);
  assert.equal(found.codespace, "");
  assert.equal(value(await chain.getTx("B".repeat(64))), null);
  assert.equal((await chain.getTx("xyz")).error.code, "INVALID_INPUT");
  assert.equal(value(await chain.searchTxs("wasm-tab_prepaid.ref='ok'")).length, 1);

  const broken = new Map([["C".repeat(64), new Error("Bad status on response: 500")]]);
  const failing = value(await MeChainClient.fromComet(testnet, fakeComet({ txs: broken }), { retry: { attempts: 2, sleep: async () => {} } }));
  assert.equal((await failing.getTx("C".repeat(64))).error.code, "READ_FAILED");
});

test("the gas price is read live, reused, and falls back to the published one", async () => {
  let reads = 0;
  const live = value(
    chainConfig("testnet", {
      fetch: async () => {
        reads += 1;
        return { status: 200, text: async () => JSON.stringify({ minimum_gas_price: "0.050000000000000000umec" }) };
      },
    }),
  );
  const chain = value(await MeChainClient.fromComet(live, fakeComet()));
  const price = await chain.minGasPrice();
  assert.equal(price.source, "live");
  assert.equal(price.numerator * 100n / price.denominator, 5n);
  await chain.minGasPrice();
  assert.equal(reads, 1);

  const down = value(chainConfig("testnet", { fetch: async () => ({ status: 404, text: async () => "{}" }) }));
  assert.equal((await value(await MeChainClient.fromComet(down, fakeComet())).minGasPrice()).source, "published");
  const wrongDenom = value(chainConfig("testnet", { fetch: async () => ({ status: 200, text: async () => '{"minimum_gas_price":"1uother"}' }) }));
  assert.equal((await value(await MeChainClient.fromComet(wrongDenom, fakeComet())).minGasPrice()).source, "published");
  const throwing = value(chainConfig("testnet", { fetch: async () => { throw new Error("offline"); } }));
  assert.equal((await value(await MeChainClient.fromComet(throwing, fakeComet())).minGasPrice()).source, "published");
});
