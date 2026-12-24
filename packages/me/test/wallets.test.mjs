/**
 * Finding and connecting wallets, against fakes of the Meta Earth Wallet
 * extension (the exact request string and its error codes) and of Keplr with
 * both key styles (chain setup, a stored setup that wins, and the transaction
 * it signs carrying the key type ME accepts and the granter), and a key of our
 * own through the same code. Mainnet and testnet are never reached.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { decodeTxRaw } from "@cosmjs/proto-signing";
import { MsgSend } from "cosmjs-types/cosmos/bank/v1beta1/tx";
import { MeKey, parseGasPrice, txHashOf } from "@tabai/chain";

import { connectExtension, extensionRequest } from "../dist/extension.js";
import { connectWallet, detectWallets, inMePass, keyWallet, ME_TESTNET, MeError, signsAnyMessage, WALLETS } from "../dist/index.js";
import { connectKeplr, styleOfKey, suggestedChain, withKeyAlgo } from "../dist/keplr.js";
import { openKeyWallet } from "../dist/key.js";
import { channelPresence, findBridgeChannel } from "../dist/mepass/index.js";
import { pipelineError } from "../dist/pipeline.js";
import { ADDRESS, callIn, fails, fakeHost, HASH, inBlock, landedFetch, PROBE, turn, value } from "./support.mjs";
import { readmeBlocks } from "./readme.mjs";

const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const GRANTER = "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m";
const TESTNET = { network: "testnet", appName: "Shop" };

/* ---------------------------------------------------------------- detection */

const keplrApi = { experimentalSuggestChain() {}, getKey() {} };
const extensionApi = { connect() {}, requestTransaction() {} };

test("detection prefers the ME Pass container, then the extension, then Keplr", () => {
  const first = (window) => detectWallets({ window }).find((wallet) => wallet.available)?.kind;
  assert.equal(first({}), undefined);
  assert.equal(first({ keplr: keplrApi }), "keplr");
  assert.equal(first({ keplr: keplrApi, meWallet: extensionApi }), "mewallet");
  assert.equal(first({ keplr: keplrApi, meWallet: extensionApi, jsToApp: { postMessage() {} } }), "mepass");
  const all = detectWallets({ window: { keplr: keplrApi }, appName: "Shop" });
  assert.deepEqual(all.map((wallet) => [wallet.kind, wallet.name, wallet.available]), [
    ["mepass", "ME Pass", false],
    ["mewallet", "Meta Earth Wallet extension", false],
    ["keplr", "Keplr", true],
  ]);
  assert.equal(all[0].reason, "Open Shop inside the ME Pass app to sign with it.");
  assert.match(all[1].reason, /not installed/);
  assert.equal(all[2].reason, undefined);
  // On a server there is no window, and no wallet.
  assert.deepEqual(detectWallets().map((wallet) => wallet.available), [false, false, false]);
  assert.equal(inMePass(), false);
});

test("each of the five ME Pass channels is found, and one without its method is not", () => {
  const seen = [];
  const record = (...args) => seen.push(args);
  const cases = [
    ["window.flutter_inappwebview", { flutter_inappwebview: { callHandler: record } }],
    ["window.webkit.messageHandlers.jsToApp", { webkit: { messageHandlers: { jsToApp: { postMessage: record } } } }],
    ["window.jsToApp", { jsToApp: { postMessage: record } }],
    ["window.JSBright", { JSBright: { postMessage: record } }],
    ["window.MyKotlinObject", { MyKotlinObject: { postMessage: record } }],
  ];
  for (const [name, win] of cases) {
    const channel = findBridgeChannel(win);
    assert.equal(channel?.name, name);
    assert.equal(inMePass(win), true);
    assert.deepEqual(channelPresence(win).filter((found) => found.present).map((found) => found.name), [name]);
    channel?.post("payload");
  }
  assert.deepEqual(seen[0], ["jsToApp", "payload"]);
  assert.deepEqual(seen[1], ["payload"]);
  assert.equal(findBridgeChannel({ jsToApp: {} }), undefined);
  // A host object that throws when touched is no channel.
  const hostile = Object.defineProperty({}, "jsToApp", { get: () => { throw new Error("no"); } });
  assert.equal(findBridgeChannel(hostile), undefined);
});

/* ---------------------------------------------------------------- the extension */

function fakeExtension(script = {}) {
  const requests = [];
  let sent = 0;
  return {
    requests,
    api: {
      connect: async (request) => {
        requests.push(request);
        return script.connect ?? { status: "success", addressList: [ADDRESS] };
      },
      requestTransaction: async (request) => {
        requests.push(request);
        // A hash of its own per transaction, as on chain; `script.tx` answers the same each time.
        return script.tx ?? { txHash: sent++ === 0 ? HASH.toLowerCase() : (sent.toString(16) + HASH).slice(0, 64) };
      },
    },
  };
}

test("the extension gets exactly its six fields, with msg and funds as JSON strings and funds left out when empty", async () => {
  const fake = fakeExtension();
  const wallet = await value(connectExtension(fake.api, TESTNET));
  assert.deepEqual([wallet.kind, wallet.address, wallet.network, wallet.keyStyle], ["mewallet", ADDRESS, "testnet", undefined]);
  assert.equal(signsAnyMessage(wallet), false);
  assert.equal(fake.requests[0], "{}");
  const hashes = [];
  assert.deepEqual(await wallet.submit(PROBE, { whoami: {} }, [], { onHash: (hash) => hashes.push(hash) }), { ok: true, value: { hash: HASH } });
  assert.deepEqual(hashes, [HASH]);
  assert.deepEqual(JSON.parse(fake.requests[1]), {
    transactionType: "ContractExecution",
    initiatingAddress: ADDRESS,
    contractAddress: PROBE,
    msg: '{"whoami":{}}',
  });
  await wallet.submit(PROBE, { settle: {} }, [{ denom: "umec", amount: 5n }], { memo: "hi" });
  const withFunds = JSON.parse(fake.requests[2]);
  assert.equal(withFunds.funds, '[{"denom":"umec","amount":"5"}]');
  assert.equal(withFunds.memo, "hi");
  assert.deepEqual(Object.keys(withFunds).sort(), ["contractAddress", "funds", "initiatingAddress", "memo", "msg", "transactionType"]);
  assert.equal("memo" in JSON.parse(extensionRequest(ADDRESS, { contract: PROBE, msg: {}, funds: [] }, "")), false);
  // It would drop a fee granter in silence, so the kit refuses one before the extension is asked.
  await fails(wallet.submit(PROBE, { whoami: {} }, [], { feeGranter: GRANTER }), (error) => error.code === "unsupported");
  assert.equal(fake.requests.length, 3);
});

test("the extension's error codes are worded, including a window that could not open", async () => {
  const cases = [
    ["AUTH_USER_REJECTED", "rejected"],
    ["TX_USER_REJECTED", "rejected"],
    ["BRIDGE_REQUEST_TIMEOUT", "timeout"],
    ["AUTH_POPUP_OPEN_FAILED", "popup_blocked"],
    ["SOMETHING_ELSE", "unavailable"],
  ];
  for (const [code, expected] of cases) {
    const wallet = await value(connectExtension(fakeExtension({ tx: JSON.stringify({ status: "error", code }) }).api, TESTNET));
    const error = await fails(wallet.submit(PROBE, {}), (failed) => failed.code === expected);
    if (expected === "unavailable") assert.match(error.hint, /same network as Shop/);
    // Only a clear refusal may simply be tried again: after anything else it may have sent the transaction.
    assert.equal(/^Check the extension's activity list before trying again/.test(error.hint), expected === "timeout" || expected === "unavailable", code);
  }
  const connecting = (connect) => connectExtension(fakeExtension({ connect }).api, TESTNET);
  await fails(connecting({ status: "error", code: "AUTH_USER_REJECTED" }), (error) => error.code === "rejected");
  for (const code of ["BRIDGE_REQUEST_TIMEOUT", "SOMETHING_ELSE"]) await fails(connecting({ status: "error", code }), (error) => /then try again\.$/.test(error.hint) && !/activity list/.test(error.hint));
  await fails(connecting({ status: "success", addressList: [] }), (error) => error.code === "unknown_answer");
  await fails(connecting({ status: "success", addressList: "odd" }), (error) => error.code === "unknown_answer");
  const noHash = await value(connectExtension(fakeExtension({ tx: { ok: true } }).api, TESTNET));
  await fails(noHash.submit(PROBE, {}), (error) => error.code === "unknown_answer" && /activity list/.test(error.hint));
  const throwing = { connect: async () => { throw new Error("locked"); }, requestTransaction: async () => { throw new Error("gone"); } };
  await fails(connectExtension(throwing, TESTNET), (error) => error.code === "unavailable" && /locked/.test(error.message));
  await fails((await value(connectExtension(throwing, { ...TESTNET, address: ADDRESS }))).submit(PROBE, {}), (error) => error.code === "unavailable" && /gone/.test(error.message) && /activity list/.test(error.hint));
});

test("the extension's active address is the one used, and an address it shared before opens no window", async () => {
  const other = GRANTER;
  const active = fakeExtension({ connect: { data: { addressList: [{ address: ADDRESS }, { address: other, isActive: true }] } } });
  assert.equal((await value(connectExtension(active.api, TESTNET))).address, other);
  const known = fakeExtension();
  assert.equal((await value(connectExtension(known.api, { ...TESTNET, address: ADDRESS }))).address, ADDRESS);
  assert.deepEqual(known.requests, []);
  // A remembered address that is not one is asked for again.
  assert.equal((await value(connectExtension(known.api, { ...TESTNET, address: "me1nope" }))).address, ADDRESS);
  assert.deepEqual(known.requests, ["{}"]);
});

test("the extension: execute that never lands says the wallet may be on the other network", async () => {
  const empty = async () => ({ status: 200, text: async () => '{"total":"0","tx_responses":[]}' });
  const wallet = await value(connectExtension(fakeExtension().api, { ...TESTNET, fetch: empty, landTimeoutMs: 0 }));
  await fails(wallet.execute(PROBE, { whoami: {} }), (error) => error.code === "not_in_block" && error.txHash === HASH && /other network/.test(error.hint));
});

test("the extension: what onHash throws changes nothing, for the money has moved", async (t) => {
  const printed = t.mock.method(console, "error", () => undefined);
  const wallet = await value(connectExtension(fakeExtension().api, TESTNET));
  for (const onHash of [() => { throw new Error("a bug in the page"); }, async () => { throw new Error("a bug in the page"); }]) {
    await value(wallet.submit(PROBE, { whoami: {} }, [], { onHash }));
  }
  await turn();
  assert.deepEqual(printed.mock.calls.map((call) => call.arguments[0].message), ["a bug in the page", "a bug in the page"]);
});

test("the extension: a hash it gave before is already_sent, never a second transaction", async () => {
  const wallet = await value(connectExtension(fakeExtension({ tx: { txHash: HASH } }).api, TESTNET));
  const hashes = [];
  const onHash = (hash) => hashes.push(hash);
  await value(wallet.submit(PROBE, { whoami: {} }, [], { onHash }));
  await fails(wallet.submit(PROBE, { whoami: {} }, [], { onHash }), (error) => error.code === "already_sent" && error.txHash === HASH && /memo of its own/.test(error.hint));
  assert.deepEqual(hashes, [HASH]);
});

test("the extension sends by itself, so execute compares what is in the block with the call: signer, contract, message and coins", async () => {
  const funds = [{ denom: "umec", amount: "5" }, { denom: "uusdt", amount: "7" }];
  const execute = async (answer, asked = funds) => {
    const wallet = await value(connectExtension(fakeExtension().api, { ...TESTNET, fetch: landedFetch(answer) }));
    return wallet.execute(PROBE, { pay: { to: ADDRESS, n: 1 } }, asked);
  };
  const call = callIn(ADDRESS, PROBE, { pay: { n: 1, to: ADDRESS } }, [funds[1], funds[0]]);
  // The order of keys and of coins does not matter, and neither does a bigint amount.
  assert.equal((await value(execute(inBlock(HASH, [call])))).height, 100);
  assert.equal((await value(execute(inBlock(HASH, [call]), funds.map(({ denom, amount }) => ({ denom, amount: BigInt(amount) }))))).hash, HASH);
  for (const [messages, words] of [
    [[{ ...call, sender: GRANTER }], /the sender is me1exw/],
    [[{ ...call, contract: ADDRESS }], /the contract is me15p7/],
    [[{ ...call, msg: { pay: { to: GRANTER, n: 1 } } }], /the message is \{"pay"/],
    [[{ ...call, funds: [] }], /the funds are none, not 5 umec, 7 uusdt/],
    [[{ ...call, funds: [funds[0], { denom: "uusdt", amount: "700" }] }], /the funds are 5 umec, 700 uusdt/],
    [[{ ...call, funds: [null] }], /the funds are/],
    [[call, call], /not one contract call/],
    [[{ ...call, "@type": "/cosmos.bank.v1beta1.MsgSend" }], /not one contract call/],
    [[], /not one contract call/],
    [[null], /not one contract call/],
  ]) {
    await fails(execute(inBlock(HASH, messages)), (error) => error.code === "other_call_in_block" && error.txHash === HASH && words.test(error.message) && /Look it up by its hash/.test(error.hint));
  }
  // What it cost and did is on chain either way, so a refusal in the block is still told as that.
  await fails(execute(inBlock(HASH, [call], { code: 5, raw_log: "out of gas in location: x" })), (error) => error.code === "refused_by_chain");
  // Where the node does not say what the transaction carried, nobody can tell, and that is no success either.
  for (const tx of [undefined, {}, { body: {} }, { body: { messages: "odd" } }]) {
    await fails(execute({ ...inBlock(HASH, []), tx }), (error) => error.code === "unknown_answer" && error.txHash === HASH && /Do not send it again/.test(error.hint));
  }
});

/* ---------------------------------------------------------------- Keplr */

const price = parseGasPrice("0.020000000000000000umec");

/** A stand-in for the chain client: records what is broadcast and takes it, or refuses it by `refuse`. */
function fakeChain({ refuse, simulateError, gasPrice = price } = {}) {
  const sent = [];
  const chain = {
    config: { network: ME_TESTNET, rpcUrl: "https://rpc.example", restUrl: "https://rest.example" },
    getAccount: async (address) => ({ ok: true, value: { address, pubkey: null, accountNumber: 7, sequence: 3 } }),
    simulate: async () => (simulateError === undefined ? { ok: true, value: 150_000n } : { ok: false, error: simulateError }),
    minGasPrice: async () => gasPrice.value,
    comet: {
      broadcastTxSync: async ({ tx }) => {
        sent.push(tx);
        if (refuse instanceof Error) throw refuse;
        return refuse ?? { code: 0, hash: new Uint8Array() };
      },
    },
  };
  return { open: async () => ({ ok: true, value: chain }), sent };
}

/** A fake Keplr holding one key, which keeps the first setup it is given for a chain id. */
async function fakeKeplr(stored) {
  const suggested = [];
  let style = stored;
  const keys = {
    standard: await value(MeKey.fromMnemonic(MNEMONIC, { kind: "secp256k1" })),
    evm: await value(MeKey.fromMnemonic(MNEMONIC, { kind: "ethsecp256k1" })),
  };
  const key = () => keys[style ?? "standard"];
  return {
    suggested,
    async experimentalSuggestChain(info) {
      suggested.push(info);
      style ??= info.features.includes("eth-address-gen") ? "evm" : "standard";
    },
    async enable() {},
    async getKey() {
      return { name: "test", algo: key().kind, bech32Address: key().address, pubKey: key().pubkey };
    },
    getOfflineSigner() {
      // As Keplr 0.13.53: the offline signer lists every account as "secp256k1",
      // even when `getKey` reports "ethsecp256k1" for an eth-key-sign chain.
      const offline = key().offlineSigner();
      return {
        getAccounts: async () => (await offline.getAccounts()).map((account) => ({ ...account, algo: "secp256k1" })),
        signDirect: offline.signDirect.bind(offline),
      };
    },
  };
}

test("the suggested chain setup differs only in the EVM features", () => {
  const config = { network: ME_TESTNET, rpcUrl: "https://shop.example/rpc", restUrl: "https://shop.example/rest" };
  const evm = suggestedChain(config, "evm");
  const standard = suggestedChain(config, "standard");
  assert.deepEqual(evm.features, ["cosmwasm", "eth-address-gen", "eth-key-sign"]);
  assert.deepEqual(standard.features, ["cosmwasm"]);
  assert.deepEqual({ ...evm, features: [] }, { ...standard, features: [] });
  assert.equal(evm.bip44.coinType, 118);
  assert.equal(evm.chainId, "mechain_400-1");
  assert.deepEqual([evm.rpc, evm.rest], [config.rpcUrl, config.restUrl]);
  assert.equal(evm.feeCurrencies[0].coinDecimals, 8);
  assert.deepEqual(["ethsecp256k1", "eth_secp256k1", "secp256k1", "ed25519"].map((algo) => styleOfKey({ algo })), ["evm", "evm", "standard", undefined]);
});

const KEY_TYPE = { evm: "/ethermint.crypto.v1.ethsecp256k1.PubKey", standard: "/cosmos.crypto.secp256k1.PubKey" };

for (const style of ["evm", "standard"]) {
  test(`Keplr with ${style} keys signs the right key type, keeps the granter and the memo, and knows the hash early`, async () => {
    const keplr = await fakeKeplr();
    const { open, sent } = fakeChain();
    const wallet = await value(connectKeplr(keplr, { ...TESTNET, keyStyle: style }, open));
    assert.deepEqual([wallet.kind, wallet.keyStyle, wallet.supports.feeGranter], ["keplr", style, true]);
    assert.deepEqual(keplr.defaultOptions, { sign: { preferNoSetFee: true, preferNoSetMemo: true } });
    let early;
    const { hash } = await value(wallet.submit(PROBE, { whoami: {} }, [], { feeGranter: GRANTER, memo: "hello", onHash: (known) => (early = [known, sent.length]) }));
    assert.deepEqual(early, [hash, 0], "the hash is known before anything is sent");
    const tx = decodeTxRaw(sent[0]);
    assert.equal(tx.authInfo.signerInfos[0].publicKey.typeUrl, KEY_TYPE[style]);
    assert.equal(tx.authInfo.fee.granter, GRANTER);
    assert.equal(tx.body.memo, "hello");
    assert.equal(hash, txHashOf(sent[0]));
  });
}

test("Keplr's offline signer calls every key secp256k1, so the key type comes from getKey, for its own account only", async () => {
  const evm = await value(MeKey.fromMnemonic(MNEMONIC, { kind: "ethsecp256k1" }));
  const other = { address: ADDRESS, algo: "secp256k1", pubkey: new Uint8Array(33) };
  const offline = {
    getAccounts: async () => [{ address: evm.address, algo: "secp256k1", pubkey: evm.pubkey }, other],
    signDirect: evm.offlineSigner().signDirect,
  };
  const accounts = await withKeyAlgo(offline, { algo: "ethsecp256k1", bech32Address: evm.address }).getAccounts();
  assert.equal(accounts[0].algo, "ethsecp256k1");
  assert.deepEqual(accounts[1], other);
  // A getKey that disagrees with the address still fails the address check.
  const keplr = await fakeKeplr("evm");
  keplr.getKey = async () => ({ algo: "secp256k1", bech32Address: evm.address, pubKey: evm.pubkey });
  await fails(connectKeplr(keplr, TESTNET, fakeChain().open), (error) => error.code === "wrong_address_style");
});

test("Keplr that already holds the other setup keeps it, and the wallet says which style it has", async () => {
  const wallet = await value(connectKeplr(await fakeKeplr("standard"), { ...TESTNET, keyStyle: "evm" }, fakeChain().open));
  assert.equal(wallet.keyStyle, "standard");
});

test("a declined Keplr prompt, a locked wallet and a key type ME does not use are worded errors", async () => {
  const declined = { ...(await fakeKeplr()), experimentalSuggestChain: async () => Promise.reject(new Error("Request rejected")) };
  await fails(connectKeplr(declined, TESTNET), (error) => error.code === "rejected");
  const broken = { ...(await fakeKeplr()), enable: async () => Promise.reject(new Error("no such chain")) };
  await fails(connectKeplr(broken, TESTNET), (error) => error.code === "unavailable" && /no such chain/.test(error.message));
  const locked = { ...(await fakeKeplr()), getKey: async () => Promise.reject(new Error("locked")) };
  await fails(connectKeplr(locked, TESTNET), (error) => error.code === "unavailable" && /locked/.test(error.message));
  const odd = { ...(await fakeKeplr()), getKey: async () => ({ algo: "ed25519", bech32Address: ADDRESS, pubKey: new Uint8Array(32) }) };
  await fails(connectKeplr(odd, TESTNET), (error) => error.code === "wrong_address_style" && /ed25519/.test(error.message));
});

test("a refusal before a block is worded as nothing sent, by its cause", async () => {
  const submit = async (script) => (await value(connectKeplr(await fakeKeplr(), TESTNET, fakeChain(script).open))).submit(PROBE, { whoami: {} });
  await fails(submit({ refuse: { code: 5, codespace: "sdk", log: "insufficient funds" } }), (error) => error.code === "insufficient_funds" && error.txHash === undefined);
  await fails(submit({ refuse: { code: 38, codespace: "sdk", log: "fee-grant not found: not allowed to pay fees" } }), (error) => error.code === "fee_grant_unavailable");
  const contract = { category: "CHAIN", code: "CONTRACT_ERROR", message: "it failed in simulation", retryable: false, details: { contractMessage: "owner is frozen" } };
  await fails(submit({ simulateError: contract }), (error) => error.code === "refused_by_chain" && error.message === "The network refused it: owner is frozen" && /^Nothing was sent/.test(error.hint));
  const down = { category: "UPSTREAM", code: "READ_FAILED", message: "reading the account failed", retryable: true };
  await fails(submit({ simulateError: down }), (error) => error.code === "node_unreachable");
  const failure = (code, message = "x") => pipelineError({ category: "CHAIN", code, message, retryable: false }, "Keplr").code;
  assert.deepEqual(
    [failure("SIGNER_FAILED", "Request rejected"), failure("SIGNER_FAILED", "keyring is locked"), failure("ACCOUNT_NOT_FOUND"), failure("SIGNATURE_REJECTED"), failure("INVALID_INPUT"), failure("OUT_OF_GAS")],
    ["rejected", "unavailable", "account_not_found", "wrong_address_style", "bad_input", "refused_by_chain"],
  );
});

test("Keplr signs a message that is not a contract call, and refuses to strand coins in a contract", async () => {
  const { open, sent } = fakeChain();
  const wallet = await value(connectKeplr(await fakeKeplr(), { ...TESTNET, keyStyle: "standard" }, open));
  assert.equal(signsAnyMessage(wallet), true);
  const pay = (toAddress) => wallet.submitMessages([{ typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: wallet.address, toAddress, amount: [{ denom: "umec", amount: "1" }] } }]);
  await value(pay(ADDRESS));
  const tx = decodeTxRaw(sent[0]);
  assert.equal(tx.body.messages[0].typeUrl, "/cosmos.bank.v1beta1.MsgSend");
  assert.equal(tx.authInfo.fee.granter, "");
  await fails(pay(PROBE), (error) => error.code === "bad_input" && /stranded/.test(error.message));
  assert.equal(sent.length, 1);
});

/* ---------------------------------------------------------------- a key of your own */

for (const style of ["standard", "evm"]) {
  test(`a key of your own signs in the ${style} style through the same interface`, async () => {
    const { open, sent } = fakeChain();
    const wallet = await value(openKeyWallet({ mnemonic: MNEMONIC }, { network: "testnet", keyStyle: style }, open));
    const key = await value(MeKey.fromMnemonic(MNEMONIC, { kind: style === "evm" ? "ethsecp256k1" : "secp256k1" }));
    assert.deepEqual([wallet.kind, wallet.address, wallet.keyStyle], ["key", key.address, style]);
    await value(wallet.submit(PROBE, { whoami: {} }));
    assert.equal(decodeTxRaw(sent[0]).authInfo.signerInfos[0].publicKey.typeUrl, KEY_TYPE[style]);
  });
}

test("the README's payment to a person is one MsgSend from the key in the file, and the hash of what was sent", async (t) => {
  const { open, sent } = fakeChain();
  const { code } = readmeBlocks().find(({ file }) => file === "send.js");
  const folder = mkdtempSync(join(tmpdir(), "me-send-"));
  const argv = process.argv;
  t.after(() => {
    process.argv = argv;
    delete globalThis.standIn;
    rmSync(folder, { recursive: true, force: true });
  });
  writeFileSync(join(folder, "phrase"), `${MNEMONIC}\n`);
  globalThis.standIn = { keyWallet: (secret, options) => openKeyWallet(secret, options, open), waitForTx: async (hash, options) => ({ ok: options.network === "testnet", value: { hash, height: 7 } }) };
  writeFileSync(join(folder, "send.mjs"), code.replace('"@trytabai/me"', JSON.stringify("data:text/javascript,export const { keyWallet, waitForTx } = globalThis.standIn;")));
  process.argv = [...argv.slice(0, 2), join(folder, "phrase"), ADDRESS];
  const log = t.mock.method(console, "log", () => {});
  await import(pathToFileURL(join(folder, "send.mjs")).href);

  assert.equal(sent.length, 1);
  const { body } = decodeTxRaw(sent[0]);
  const { address } = await value(MeKey.fromMnemonic(MNEMONIC, { kind: "secp256k1" }));
  assert.deepEqual(body.messages.map(({ typeUrl, value: bytes }) => [typeUrl, MsgSend.decode(bytes)]), [["/cosmos.bank.v1beta1.MsgSend", { fromAddress: address, toAddress: ADDRESS, amount: [{ denom: "umec", amount: "100000" }] }]]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [`paid in block 7: ${txHashOf(sent[0])}`]);
});

test("an error in JSON keeps its message", () => {
  const error = new MeError("rejected", "You declined it.", "Nothing was sent.", { txHash: HASH });
  assert.deepEqual(JSON.parse(JSON.stringify({ ok: false, error })), { ok: false, error: { name: "MeError", code: "rejected", message: "You declined it.", hint: "Nothing was sent.", txHash: HASH } });
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(new MeError("timeout", "a", "b")))), ["name", "code", "message", "hint"]);
});

test("a fee the node makes too high is refused before anything is signed, unless the call allows it", async () => {
  // 60,000 umec a unit of gas: at that price one whoami would cost 117 MEC.
  const { open, sent } = fakeChain({ gasPrice: parseGasPrice("60000.0umec") });
  const keplr = await value(connectKeplr(await fakeKeplr(), TESTNET, open));
  const key = await value(openKeyWallet({ mnemonic: MNEMONIC }, { network: "testnet" }, open));
  for (const wallet of [keplr, key]) {
    await fails(wallet.submit(PROBE, { whoami: {} }), (error) => error.code === "fee_too_high" && /a fee of 117 MEC, more than the 0\.01 MEC/.test(error.message) && /^Nothing was signed or sent/.test(error.hint) && error.txHash === undefined);
    await fails(wallet.submitMessages([{ typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: wallet.address, toAddress: ADDRESS, amount: [{ denom: "umec", amount: "1" }] } }]), (error) => error.code === "fee_too_high");
  }
  assert.equal(sent.length, 0);
  await value(key.submit(PROBE, { whoami: {} }, [], { maxFee: 11_700_000_000n }));
  assert.equal(sent.length, 1);
  await fails(key.submit(PROBE, { whoami: {} }, [], { maxFee: 11_699_999_999n }), (error) => error.code === "fee_too_high");
  await fails(key.submit(PROBE, { whoami: {} }, [], { maxFee: 5 }), (error) => error.code === "bad_input" && /bigint/.test(error.message));
  // The other wallets choose the fee themselves, so a ceiling would be dropped in silence.
  const extension = fakeExtension();
  await fails((await value(connectExtension(extension.api, TESTNET))).submit(PROBE, {}, [], { maxFee: 1n }), (error) => error.code === "unsupported" && /chooses the fee itself/.test(error.message));
  assert.equal(extension.requests.length, 1, "only the connection");
});

test("the same call twice from one key, before the first is in a block, is already_sent the second time", async () => {
  const { open, sent } = fakeChain();
  const wallet = await value(openKeyWallet({ mnemonic: MNEMONIC }, { network: "testnet" }, open));
  const first = await value(wallet.submit(PROBE, { pay: {} }));
  await fails(wallet.submit(PROBE, { pay: {} }), (error) => error.code === "already_sent" && error.txHash === first.hash && /memo of its own/.test(error.hint));
  assert.equal(sent.length, 1);
  assert.notEqual((await value(wallet.submit(PROBE, { pay: {} }, [], { memo: "2" }))).hash, first.hash);
  // Another program over the same key sent it: only the node can know, and it says so.
  const known = fakeChain({ refuse: new Error('{"code":-32603,"message":"Internal error","data":"tx already exists in cache"}') });
  const second = await value(openKeyWallet({ mnemonic: MNEMONIC }, { network: "testnet" }, known.open));
  await fails(second.submit(PROBE, { pay: {} }), (error) => error.code === "already_sent" && error.txHash === first.hash);
});

test("a key: when onHash throws, nothing is sent", async () => {
  const { open, sent } = fakeChain();
  const wallet = await value(openKeyWallet({ mnemonic: MNEMONIC }, { network: "testnet" }, open));
  for (const onHash of [() => { throw new Error("the disk is full"); }, async () => { throw new Error("the disk is full"); }]) {
    await fails(wallet.submit(PROBE, { whoami: {} }, [], { onHash }), (error) => error.code === "not_recorded" && /was not sent/.test(error.message) && /the disk is full/.test(error.raw));
  }
  assert.equal(sent.length, 0);
  await value(wallet.submit(PROBE, { whoami: {} }));
});

test("a key of your own: the default is the standard style, an index picks an account, and a bad secret is never repeated", async () => {
  const { open } = fakeChain();
  const first = await value(openKeyWallet({ mnemonic: MNEMONIC }, { network: "testnet" }, open));
  assert.equal(first.keyStyle, "standard");
  assert.notEqual((await value(openKeyWallet({ mnemonic: MNEMONIC }, { network: "testnet", index: 1 }, open))).address, first.address);
  const raw = await value(openKeyWallet({ privateKey: new Uint8Array(32).fill(7) }, { network: "testnet" }, open));
  assert.match(raw.address, /^me1/);
  const secret = "zebra yellow secretword";
  const error = await fails(keyWallet({ mnemonic: secret }, { network: "testnet" }), (failed) => failed.code === "bad_input");
  assert.doesNotMatch(`${error.message} ${error.hint} ${error.raw}`, /zebra|yellow|secretword/);
  await fails(keyWallet({ privateKey: new Uint8Array(3) }, { network: "testnet" }), (failed) => failed.code === "bad_input");
  await fails(keyWallet({ mnemonic: MNEMONIC }, { network: "moonnet" }), (failed) => failed.code === "bad_input" && /moonnet/.test(failed.message));
  // An environment variable nobody set.
  for (const unset of [undefined, {}, { mnemonic: undefined }]) await fails(keyWallet(unset, { network: "testnet" }), (failed) => failed.code === "bad_input" && /No key/.test(failed.message));
});

/* ---------------------------------------------------------------- connectWallet */

test("connectWallet reaches each wallet in the window it is given, and says when one is not there", async () => {
  assert.equal((await value(connectWallet("mewallet", { ...TESTNET, window: { meWallet: fakeExtension().api } }))).kind, "mewallet");
  const mepass = fakeHost(undefined, { address: ADDRESS });
  const mainnet = { network: "mainnet", rpcUrl: "https://shop.example/rpc", restUrl: "https://shop.example/rest" };
  assert.equal((await value(connectWallet("mepass", { ...mainnet, window: mepass.host }))).address, ADDRESS);
  for (const kind of ["mepass", "mewallet", "keplr"]) {
    await fails(connectWallet(kind, { ...TESTNET, window: {} }), (error) => error.code === "unavailable" && /ME Pass app|not installed/.test(error.message));
    await fails(connectWallet(kind), (error) => error.code === "bad_input" && /network/.test(error.message));
  }
  await fails(connectWallet("toString", TESTNET), (error) => error.code === "bad_input" && /mepass, mewallet, keplr/.test(error.hint));
  // A wallet that misbehaves in a way nobody thought of is still an answer.
  const odd = { ...(await fakeKeplr("standard")), getOfflineSigner: () => { throw new Error("surprise"); } };
  await fails(connectWallet("keplr", { ...TESTNET, window: { keplr: odd } }), (error) => error.code === "unavailable" && /surprise/.test(error.message));
});

test("what each wallet can do is data, and agrees with what it is asked for", () => {
  assert.deepEqual(Object.keys(WALLETS), ["mepass", "mewallet", "keplr", "key"]);
  assert.deepEqual(Object.entries(WALLETS).filter(([, wallet]) => wallet.feeGranter).map(([kind]) => kind), ["keplr", "key"]);
  assert.deepEqual(WALLETS.mepass.networks, ["mainnet"]);
});
