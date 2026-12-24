/**
 * The signer adapter, against fakes of every signer it speaks to: the ME Pass
 * bridge (each of its five channels, answers, silence, odd `txnData`), the
 * Meta Earth Wallet extension (the exact request string and its error codes),
 * and Keplr with both key styles (chain setup, a stored setup that wins, and
 * the transaction it signs carrying the key type ME accepts and the granter).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { decodeTxRaw } from "@cosmjs/proto-signing";
import { MeKey, parseGasPrice, txHashOf, type MeChainClient } from "@tabai/chain";
import { sha256Hex } from "@trytabai/explain";
import { ME_TESTNET } from "@tabai/shared";

import { browserEndpoints } from "../src/config/endpoints";
import { detectSigners, findBridgeChannel, preferredSigner } from "../src/signer/detect";
import { connectKeplr, styleOfKey, suggestChainInfo, withKeyAlgo, type KeplrLike } from "../src/signer/keplr";
import { hashFromTxnData, MePassBridge, mepassSigner, readBridgeMessage } from "../src/signer/mepass";
import { connectMeWallet, meWalletRequest } from "../src/signer/mewallet";
import { SignerError } from "../src/signer/types";

const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const CONTRACT = "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z";
const GRANTER = "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m";
const ADDRESS = "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq";
const HASH = "DFFE0BCA48DA1727BF366654EBF82CF1B0DBC8986D0CD556BA3A714D3C748450";

/* ---------------------------------------------------------------- detection */

test("detection prefers the ME Pass container, then the extension, then Keplr", () => {
  const keplr = { experimentalSuggestChain() {}, getKey() {} };
  const meWallet = { connect() {}, requestTransaction() {} };
  assert.equal(preferredSigner({}), undefined);
  assert.equal(preferredSigner({ keplr }), "keplr");
  assert.equal(preferredSigner({ keplr, meWallet }), "mewallet");
  assert.equal(preferredSigner({ keplr, meWallet, jsToApp: { postMessage() {} } }), "mepass");
  const all = detectSigners({ keplr });
  assert.deepEqual(all.map((s) => s.kind), ["mepass", "mewallet", "keplr"]);
  assert.equal(all.find((s) => s.kind === "keplr")?.available, true);
  assert.match(detectSigners({}).find((s) => s.kind === "keplr")?.reason ?? "", /not installed/);
});

test("each of the five ME Pass channels is found, and one without its method is not", () => {
  const seen: unknown[][] = [];
  const record = (...args: unknown[]) => seen.push(args);
  const cases: [string, object][] = [
    ["window.flutter_inappwebview", { flutter_inappwebview: { callHandler: record } }],
    ["window.webkit.messageHandlers.jsToApp", { webkit: { messageHandlers: { jsToApp: { postMessage: record } } } }],
    ["window.jsToApp", { jsToApp: { postMessage: record } }],
    ["window.JSBright", { JSBright: { postMessage: record } }],
    ["window.MyKotlinObject", { MyKotlinObject: { postMessage: record } }],
  ];
  for (const [name, win] of cases) {
    const channel = findBridgeChannel(win);
    assert.equal(channel?.name, name);
    channel?.post("payload");
  }
  assert.deepEqual(seen[0], ["jsToApp", "payload"]);
  assert.deepEqual(seen[1], ["payload"]);
  assert.equal(findBridgeChannel({ jsToApp: {} }), undefined);
});

/* ---------------------------------------------------------------- ME Pass */

/** A fake ME Pass container: records what it is sent and answers through MeConnect when told to. */
function fakeMePass() {
  const host: Record<string, unknown> = {};
  const sent: { method: string; params: Record<string, unknown> }[] = [];
  host["jsToApp"] = { postMessage: (payload: string) => sent.push(JSON.parse(payload) as { method: string; params: Record<string, unknown> }) };
  const answer = (index: number, params: Record<string, unknown>) =>
    (host["MeConnect"] as (message: unknown) => unknown)(JSON.stringify({ method: sent[index]?.method, params: { methodId: sent[index]?.params["methodId"], ...params } }));
  return { host, sent, answer };
}

test("ME Pass: getUserInfo gives the address, sendAuthSign sends the exact call and reads a hash", async () => {
  const fake = fakeMePass();
  const signer = mepassSigner(fake.host, { timeoutMs: 1_000 });
  assert.equal(signer.kind, "mepass");
  assert.equal(signer.supportsFeeGranter, false);
  assert.equal(signer.grantSettlement, undefined, "ME Pass is not offered grants until tested");
  const address = signer.address();
  assert.equal(fake.sent[0]?.method, "getUserInfo");
  fake.answer(0, { address: ADDRESS, authStatus: 2 });
  assert.equal(await address, ADDRESS);

  const sent = signer.execute(CONTRACT, { whoami: {} }, []);
  // The address is already known, so the call goes out after one turn and no second getUserInfo.
  await new Promise((done) => setTimeout(done, 0));
  const call = fake.sent[1];
  assert.equal(call?.method, "sendAuthSign");
  assert.equal(call?.params["method"], "sendAuthSign");
  assert.equal(call?.params["type"], "MsgExecuteContract");
  assert.equal(call?.params["contract"], CONTRACT);
  assert.deepEqual(call?.params["msg"], { whoami: {} });
  assert.deepEqual(call?.params["funds"], []);
  assert.match(String(call?.params["methodId"]), /^\/tab-sendAuthSign-/);
  fake.answer(1, { authSignResult: true, txnData: HASH.toLowerCase() });
  assert.deepEqual(await sent, { txHash: HASH });
});

test("ME Pass: a refusal, an unreadable answer and silence each become a worded error", async () => {
  const fake = fakeMePass();
  const signer = mepassSigner(fake.host, { timeoutMs: 50 });
  const address = signer.address();
  fake.answer(0, { address: ADDRESS });
  await address;
  const turn = () => new Promise((done) => setTimeout(done, 0));
  const refused = signer.execute(CONTRACT, { whoami: {} }, []);
  await turn();
  fake.answer(1, { authSignResult: false, message: "user cancelled" });
  await assert.rejects(refused, (error: SignerError) => error.code === "rejected" && /user cancelled/.test(error.message));

  const odd = signer.execute(CONTRACT, { whoami: {} }, []);
  await turn();
  fake.answer(2, { authSignResult: true, txnData: "ok" });
  await assert.rejects(odd, (error: SignerError) => error.code === "unknown_answer" && error.raw !== undefined);

  const silent = signer.execute(CONTRACT, { whoami: {} }, []);
  await assert.rejects(silent, (error: SignerError) => error.code === "timeout" && /ME Pass did not answer/.test(error.message));
});

test("ME Pass: an answer without a methodId is matched by method, to the oldest open call of that method", async () => {
  const fake = fakeMePass();
  const bridge = new MePassBridge(fake.host, { name: "fake", post: (payload) => fake.sent.push(JSON.parse(payload) as never) }, 1_000);
  const pending = bridge.call("getUserInfo");
  bridge.receive({ method: "getUserInfo", params: JSON.stringify({ address: ADDRESS }) });
  assert.equal((await pending)["address"], ADDRESS);
  // Two open at once (the app connecting while a page asks): each empty-methodId answer settles the oldest.
  const first = bridge.call("getUserInfo");
  const second = bridge.call("getUserInfo");
  bridge.receive({ method: "getUserInfo", params: { methodId: "", address: ADDRESS } });
  bridge.receive({ method: "getUserInfo", params: { methodId: "", address: "me1other" } });
  assert.equal((await first)["address"], ADDRESS);
  assert.equal((await second)["address"], "me1other");
});

test("ME Pass: MeConnect wraps a handler that was already there", () => {
  const calls: unknown[] = [];
  const host: Record<string, unknown> = { MeConnect: (message: unknown) => calls.push(message) };
  new MePassBridge(host, { name: "fake", post: () => undefined });
  (host["MeConnect"] as (m: unknown) => void)({ type: "MeShare" });
  assert.deepEqual(calls, [{ type: "MeShare" }]);
});

test("txnData is read strictly: a hash, a JSON hash field, or a signed transaction hashed; never a guess", () => {
  assert.equal(hashFromTxnData(HASH), HASH);
  assert.equal(hashFromTxnData(`0x${HASH.toLowerCase()}`), HASH);
  assert.equal(hashFromTxnData({ txhash: HASH }), HASH);
  assert.equal(hashFromTxnData(JSON.stringify({ transactionHash: `0x${HASH}` })), HASH);
  // A real signed transaction from ME Pass (public on Mainnet): as TxRaw bytes, or as its three parts.
  const field = JSON.parse(readFileSync(new URL("../../../packages/chain/test/fixtures/mepass-signed.json", import.meta.url), "utf8")) as { hash: string; txRaw: string; txnData: string };
  const raw = Buffer.from(field.txRaw, "base64");
  assert.equal(hashFromTxnData(field.txRaw), sha256Hex(raw).toUpperCase());
  assert.equal(hashFromTxnData(raw.toString("hex")), field.hash);
  assert.equal(hashFromTxnData(field.txnData), field.hash);
  // Long bytes that are not a transaction are not read as one.
  const junk = new Uint8Array(200).fill(0xff);
  for (const bad of [undefined, null, "", "ok", "1234", { foo: "bar" }, "abcd".repeat(8), Buffer.from(junk).toString("base64")]) assert.equal(hashFromTxnData(bad), undefined);
});

test("readBridgeMessage flattens params and data from a string or an object", () => {
  assert.deepEqual(readBridgeMessage('{"method":"x","params":{"data":{"a":1},"b":2}}'), { method: "x", type: undefined, answer: { a: 1, data: { a: 1 }, b: 2 } });
  assert.deepEqual(readBridgeMessage({ type: "MeShare" }), { method: undefined, type: "MeShare", answer: { type: "MeShare" } });
  assert.equal(readBridgeMessage("not json"), undefined);
});

test("outside ME Pass the signer is unavailable", () => {
  assert.throws(() => mepassSigner({}), (error: SignerError) => error.code === "unavailable");
});

/* ---------------------------------------------------------------- the extension */

function fakeExtension(script: { connect?: unknown; tx?: unknown } = {}) {
  const requests: string[] = [];
  return {
    requests,
    api: {
      connect: async (request: string) => {
        requests.push(request);
        return script.connect ?? { status: "success", addressList: [ADDRESS] };
      },
      requestTransaction: async (request: string) => {
        requests.push(request);
        return script.tx ?? { txHash: HASH.toLowerCase() };
      },
    },
  };
}

test("the extension gets exactly its six fields, with msg and funds as JSON strings and funds left out when empty", async () => {
  const fake = fakeExtension();
  const signer = await connectMeWallet(fake.api);
  assert.equal(signer.kind, "mewallet");
  assert.equal(signer.supportsFeeGranter, false);
  assert.equal(signer.grantSettlement, undefined, "the extension signs contract calls only");
  assert.equal(await signer.address(), ADDRESS);
  assert.equal(fake.requests[0], "{}");
  assert.deepEqual(await signer.execute(CONTRACT, { whoami: {} }, [], { feeGranter: GRANTER }), { txHash: HASH });
  assert.deepEqual(JSON.parse(fake.requests[1] ?? ""), {
    transactionType: "ContractExecution",
    initiatingAddress: ADDRESS,
    contractAddress: CONTRACT,
    msg: '{"whoami":{}}',
  });
  const withFunds = JSON.parse(meWalletRequest(ADDRESS, CONTRACT, { settle: {} }, [{ denom: "umec", amount: "5" }], "hi")) as Record<string, string>;
  assert.equal(withFunds["funds"], '[{"denom":"umec","amount":"5"}]');
  assert.equal(withFunds["memo"], "hi");
  assert.deepEqual(Object.keys(withFunds).sort(), ["contractAddress", "funds", "initiatingAddress", "memo", "msg", "transactionType"]);
});

test("the extension's error codes are worded, including a window that could not open", async () => {
  const cases: [string, string][] = [
    ["AUTH_USER_REJECTED", "rejected"],
    ["TX_USER_REJECTED", "rejected"],
    ["BRIDGE_REQUEST_TIMEOUT", "timeout"],
    ["AUTH_POPUP_OPEN_FAILED", "popup_blocked"],
    ["SOMETHING_ELSE", "unavailable"],
  ];
  for (const [code, expected] of cases) {
    const fake = fakeExtension({ tx: JSON.stringify({ status: "error", code }) });
    const signer = await connectMeWallet(fake.api);
    await assert.rejects(signer.execute(CONTRACT, {}, []), (error: SignerError) => error.code === expected);
  }
  await assert.rejects(connectMeWallet(fakeExtension({ connect: { status: "error", code: "AUTH_USER_REJECTED" } }).api), (e: SignerError) => e.code === "rejected");
  await assert.rejects(connectMeWallet(fakeExtension({ connect: { status: "success", addressList: [] } }).api), (e: SignerError) => e.code === "unknown_answer");
  const noHash = await connectMeWallet(fakeExtension({ tx: { ok: true } }).api);
  await assert.rejects(noHash.execute(CONTRACT, {}, []), (e: SignerError) => e.code === "unknown_answer");
});

test("the extension picks the active address from an address list of objects", async () => {
  const other = "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m";
  const signer = await connectMeWallet(fakeExtension({ connect: { addressList: [{ address: ADDRESS }, { address: other, isActive: true }] } }).api);
  assert.equal(await signer.address(), other);
});

/* ---------------------------------------------------------------- Keplr */

const price = parseGasPrice("0.020000000000000000umec");

/** A stand-in for MeChainClient that records what is broadcast and includes it. */
function fakeChain() {
  const sent: Uint8Array[] = [];
  const blocks = new Set<string>();
  const chain = {
    config: { network: ME_TESTNET, rpcUrl: "https://rpc.example", restUrl: "https://rest.example" },
    getAccount: async (address: string) => ({ ok: true, value: { address, pubkey: null, accountNumber: 7, sequence: 3 } }),
    simulate: async () => ({ ok: true, value: 150_000n }),
    minGasPrice: async () => (price.ok ? price.value : undefined),
    comet: {
      broadcastTxSync: async ({ tx }: { tx: Uint8Array }) => {
        sent.push(tx);
        blocks.add(txHashOf(tx));
        return { code: 0, hash: new Uint8Array() };
      },
    },
    getTx: async (hash: string) => ({
      ok: true,
      value: blocks.has(hash) ? { hash, height: 10, code: 0, codespace: "", log: "", gasWanted: 1n, gasUsed: 1n, events: [], tx: new Uint8Array() } : null,
    }),
  };
  return { chain: chain as unknown as MeChainClient, sent };
}

/** A fake Keplr holding one key, which keeps the first setup it is given for a chain id. */
async function fakeKeplr(stored: "standard" | "evm" | undefined) {
  const suggested: { features?: string[] }[] = [];
  let style = stored;
  const keys = {
    standard: await MeKey.fromMnemonic(MNEMONIC, { kind: "secp256k1" }),
    evm: await MeKey.fromMnemonic(MNEMONIC, { kind: "ethsecp256k1" }),
  };
  const keyFor = () => {
    const made = keys[style ?? "standard"];
    assert.ok(made.ok);
    return made.value;
  };
  const wallet: KeplrLike & { suggested: typeof suggested } = {
    suggested,
    async experimentalSuggestChain(info: unknown) {
      suggested.push(info as { features?: string[] });
      style ??= (info as { features: string[] }).features.includes("eth-address-gen") ? "evm" : "standard";
    },
    async enable() {},
    async getKey() {
      const key = keyFor();
      return { name: "test", algo: key.kind === "ethsecp256k1" ? "ethsecp256k1" : "secp256k1", bech32Address: key.address, pubKey: key.pubkey };
    },
    getOfflineSigner() {
      // As Keplr 0.13.53: the offline signer lists every account as "secp256k1",
      // even when `getKey` reports "ethsecp256k1" for an eth-key-sign chain.
      const offline = keyFor().offlineSigner();
      return {
        getAccounts: async () => (await offline.getAccounts()).map((account) => ({ ...account, algo: "secp256k1" as const })),
        signDirect: offline.signDirect.bind(offline),
      };
    },
  };
  return wallet;
}

const endpoints = browserEndpoints("testnet", "http://localhost:44000");

test("the suggested chain setup differs only in the EVM features", () => {
  const evm = suggestChainInfo(endpoints, "evm");
  const standard = suggestChainInfo(endpoints, "standard");
  assert.deepEqual(evm.features, ["cosmwasm", "eth-address-gen", "eth-key-sign"]);
  assert.deepEqual(standard.features, ["cosmwasm"]);
  assert.equal(evm.bip44.coinType, 118);
  assert.equal(evm.chainId, "mechain_400-1");
  assert.equal(evm.feeCurrencies[0]?.coinDecimals, 8);
  assert.equal(styleOfKey({ algo: "ethsecp256k1" }), "evm");
  assert.equal(styleOfKey({ algo: "eth_secp256k1" }), "evm");
  assert.equal(styleOfKey({ algo: "secp256k1" }), "standard");
  assert.equal(styleOfKey({ algo: "ed25519" }), undefined);
});

for (const style of ["evm", "standard"] as const) {
  test(`Keplr with ${style} keys signs through the ME pipeline: the right key type, the granter kept, the hash early`, async () => {
    const wallet = await fakeKeplr(undefined);
    const { chain, sent } = fakeChain();
    const connection = await connectKeplr(wallet, endpoints, style, { connectChain: async () => chain });
    assert.equal(connection.actualStyle, style);
    assert.equal(connection.signer.supportsFeeGranter, true);
    assert.deepEqual(wallet.defaultOptions, { sign: { preferNoSetFee: true, preferNoSetMemo: true } });
    let early: string | undefined;
    const { txHash } = await connection.signer.execute(CONTRACT, { whoami: {} }, [], { feeGranter: GRANTER, onHash: (hash) => (early = hash) });
    assert.equal(early, txHash);
    const tx = decodeTxRaw(sent[0] ?? new Uint8Array());
    assert.equal(tx.authInfo.signerInfos[0]?.publicKey?.typeUrl, style === "evm" ? "/ethermint.crypto.v1.ethsecp256k1.PubKey" : "/cosmos.crypto.secp256k1.PubKey");
    assert.equal(tx.authInfo.fee?.granter, GRANTER);
    assert.equal(txHash, txHashOf(sent[0] ?? new Uint8Array()));
  });
}

test("Keplr's offline signer calls every key secp256k1, so the key type comes from getKey, for its own account only", async () => {
  const evm = await MeKey.fromMnemonic(MNEMONIC, { kind: "ethsecp256k1" });
  assert.ok(evm.ok);
  const other = { address: ADDRESS, algo: "secp256k1" as const, pubkey: new Uint8Array(33) };
  const offline = {
    getAccounts: async () => [{ address: evm.value.address, algo: "secp256k1" as const, pubkey: evm.value.pubkey }, other],
    signDirect: evm.value.offlineSigner().signDirect,
  };
  const fixed = withKeyAlgo(offline, { algo: "ethsecp256k1", bech32Address: evm.value.address });
  const accounts = await fixed.getAccounts();
  assert.equal(accounts[0]?.algo, "ethsecp256k1");
  assert.deepEqual(accounts[1], other);
  // A getKey that disagrees with the address still fails the address check.
  const wallet = await fakeKeplr("evm");
  wallet.getKey = async () => ({ algo: "secp256k1", bech32Address: evm.value.address, pubKey: evm.value.pubkey });
  const { chain } = fakeChain();
  await assert.rejects(connectKeplr(wallet, endpoints, "evm", { connectChain: async () => chain }), (e: SignerError) => e.code === "wrong_address_style");
});

test("Keplr that already holds the other setup keeps it, and the connection says so", async () => {
  const wallet = await fakeKeplr("standard");
  const { chain } = fakeChain();
  const connection = await connectKeplr(wallet, endpoints, "evm", { connectChain: async () => chain });
  assert.equal(connection.requestedStyle, "evm");
  assert.equal(connection.actualStyle, "standard");
  assert.equal(connection.signer.kind, "keplr");
});

test("a declined Keplr prompt and a key type ME does not use are worded errors", async () => {
  const declined = { ...(await fakeKeplr(undefined)), experimentalSuggestChain: async () => Promise.reject(new Error("Request rejected")) };
  await assert.rejects(connectKeplr(declined, endpoints, "evm"), (e: SignerError) => e.code === "rejected");
  const odd = await fakeKeplr(undefined);
  odd.getKey = async () => ({ algo: "ed25519", bech32Address: ADDRESS, pubKey: new Uint8Array(32) });
  await assert.rejects(connectKeplr(odd, endpoints, "evm"), (e: SignerError) => e.code === "wrong_address_style");
});

test("Keplr grants a fee allowance from the owner, limited to contract calls", async () => {
  const wallet = await fakeKeplr(undefined);
  const { chain, sent } = fakeChain();
  const connection = await connectKeplr(wallet, endpoints, "standard", { connectChain: async () => chain });
  const grant = connection.signer.grantFeeAllowance;
  assert.ok(grant !== undefined);
  await grant(ADDRESS, { spendLimit: 5_000_000n, denom: "umec", expiration: new Date("2027-01-01T00:00:00Z") });
  const tx = decodeTxRaw(sent[0] ?? new Uint8Array());
  assert.equal(tx.body.messages[0]?.typeUrl, "/cosmos.feegrant.v1beta1.MsgGrantAllowance");
  assert.equal(tx.authInfo.fee?.granter, "");
});

test("Keplr grants and revokes delegated settlement: MsgGrant of a contract execution authorization, then MsgRevoke", async () => {
  const wallet = await fakeKeplr(undefined);
  const { chain, sent } = fakeChain();
  const connection = await connectKeplr(wallet, endpoints, "standard", { connectChain: async () => chain });
  const { grantSettlement, revokeSettlement } = connection.signer;
  assert.ok(grantSettlement !== undefined && revokeSettlement !== undefined);
  const delegate = "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m";
  const book = "me1mmcu5h7zfg9e7ptzqh8hfvaphr95etlr07cfqjt8jattjpklfpts8wfccq";
  await grantSettlement(delegate, { book, budget: 5_000_000n, denom: "umec", expiration: new Date(Date.now() + 86_400_000), maxCalls: null, keys: ["settle_own", "settle_batch_own"] });
  const granted = decodeTxRaw(sent[0] ?? new Uint8Array());
  assert.equal(granted.body.messages[0]?.typeUrl, "/cosmos.authz.v1beta1.MsgGrant");
  assert.equal(granted.authInfo.fee?.granter, "");
  await revokeSettlement(delegate);
  assert.equal(decodeTxRaw(sent[1] ?? new Uint8Array()).body.messages[0]?.typeUrl, "/cosmos.authz.v1beta1.MsgRevoke");
  await assert.rejects(grantSettlement(connection.address, { book, budget: 1n, denom: "umec", expiration: new Date(Date.now() + 60_000), maxCalls: null, keys: ["settle_own"] }), (e: SignerError) => e.code === "refused_by_chain");
});
