/**
 * ME Pass, against fakes of its container: how a signature answer is read
 * (SUCCESS, FAIL, host errors, odd `txnData`), timeouts per method, late,
 * repeated and unmatched answers, a channel that refuses, the method
 * allow-list, masking of secrets and personal fields, the check of a signed
 * transaction against the call asked for, and the one broadcast after it.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { readBridgeMessage } from "../dist/mepass/answer.js";
import { broadcastOne } from "../dist/mepass/broadcast.js";
import {
  addressFromUserInfo,
  broadcastOnce,
  broadcastWords,
  closeMiniApp,
  connectMePass,
  maskBridgeText,
  MEPASS_METHODS,
  MePassBridge,
  observeSharedBridges,
  openOutside,
  readSignAnswer,
  readTxnData,
  sharedBridge,
} from "../dist/mepass/index.js";
import { ADDRESS, callIn, fails, fakeHost, FIELD, HASH, inBlock, landedFetch, PROBE, turn, value } from "./support.mjs";

const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex").toUpperCase();

/** The three messages ME Pass sends after one approval, with the methodId it leaves empty. */
const FIELD_ANSWERS = ["sendAuthSign", "authSign", "sendAuthSignEncryption"].map((method) => JSON.stringify({ method, params: { methodId: "", authSignResult: "SUCCESS", txnData: FIELD.txnData } }));

const MAINNET = { network: "mainnet", rpcUrl: "https://shop.example/api/me-chain/rpc", restUrl: "https://shop.example/api/me-chain/rest", appName: "Shop" };

/** The wallet over a fake container that shares its address at once. */
const mepass = (host, options) => value(connectMePass(host, { ...MAINNET, ...options }));

const traced = (bridge) => {
  const lines = [];
  bridge.observe((entry) => lines.push(entry));
  return lines;
};

const channelOf = (host) => ({ name: "window.jsToApp", post: (payload) => host.jsToApp.postMessage(payload) });

/* ---------------------------------------------------------------- reading a signature answer */

test("readSignAnswer: SUCCESS with a hash is sent; only FAIL, a cancel or result false are refusals", () => {
  assert.deepEqual(readSignAnswer({ result: true, authSignResult: "SUCCESS", txnData: HASH }), {
    outcome: "sent",
    txHash: HASH,
    txnData: { kind: "hash", words: "a 64-digit hex transaction hash", hash: HASH },
  });
  assert.equal(readSignAnswer({ authSignResult: true, txnData: HASH.toLowerCase() }).outcome, "sent");

  const fail = readSignAnswer({ result: true, authSignResult: "FAIL", message: "user cancelled" });
  assert.deepEqual(fail, { outcome: "refused", reason: "user cancelled", code: undefined });
  assert.deepEqual(readSignAnswer({ authSignResult: "FAIL" }), { outcome: "refused", reason: "FAIL", code: undefined });
  assert.deepEqual(readSignAnswer({ result: false, code: "APP_BRIDGE_ERROR", message: "App Bridge call failed." }), {
    outcome: "refused",
    reason: "App Bridge call failed.",
    code: "APP_BRIDGE_ERROR",
  });
  assert.equal(readSignAnswer({ authSignResult: "CANCELLED" }).outcome, "refused");
  // Anything that is not an explicit refusal is read for a hash: a hash is followed on chain, never declared unsent.
  assert.equal(readSignAnswer({ code: 4001, txnData: HASH }).outcome, "sent");
  assert.equal(readSignAnswer({ authSignResult: "PENDING", txnData: HASH }).outcome, "sent");
  const odd = readSignAnswer({ authSignResult: "PENDING", code: 4001, message: "waiting" });
  assert.equal(odd.outcome, "unknown");
  assert.match(odd.outcome === "unknown" ? odd.txnData.words : "", /no txnData in the answer, with authSignResult "PENDING", code 4001, message "waiting"/);
  // A string code with a SUCCESS result is not a refusal by itself.
  assert.equal(readSignAnswer({ authSignResult: "SUCCESS", code: "OK", txnData: HASH }).outcome, "sent");
});

test("readSignAnswer: a SUCCESS without a readable hash is unknown, never assumed sent", () => {
  for (const txnData of [undefined, "", "ok", "1234", { status: "done" }, "abcd".repeat(8), "{broken"]) {
    const read = readSignAnswer({ authSignResult: "SUCCESS", txnData });
    assert.equal(read.outcome, "unknown", JSON.stringify(txnData));
  }
});

test("readTxnData says what txnData looked like", () => {
  const txRaw = Buffer.from(FIELD.txRaw, "base64");
  assert.equal(readTxnData(FIELD.txRaw).kind, "base64_bytes");
  assert.equal(readTxnData(FIELD.txRaw).hash, sha256Hex(txRaw));
  assert.equal(readTxnData(txRaw.toString("hex")).kind, "hex_bytes");
  assert.equal(readTxnData(FIELD.txnData).kind, "signed_parts");
  assert.match(readTxnData(Buffer.from(new Uint8Array(200).fill(0xff)).toString("base64")).words, /200 bytes in base64 that are not a signed transaction/);
  assert.deepEqual(readTxnData({ txhash: HASH }), { kind: "object", words: "an object whose txhash field is a transaction hash", hash: HASH });
  assert.equal(readTxnData(JSON.stringify({ hash: `0x${HASH}` })).hash, HASH);
  assert.equal(readTxnData(undefined).kind, "missing");
  assert.match(readTxnData({ a: 1 }).words, /keys a and no hash or signed transaction/);
});

/* ---------------------------------------------------------------- the wallet over a fake container */

test("ME Pass: a FAIL answer is a worded refusal with ME Pass's reason and the masked raw answer", async () => {
  const fake = fakeHost(undefined, { address: ADDRESS });
  const wallet = await mepass(fake.host, { signTimeoutMs: 1_000 });
  const sent = wallet.submit(PROBE, { whoami: {} }, []);
  await fake.answerNext("sendAuthSign", { result: true, authSignResult: "FAIL", message: "User rejected", token: "secret-session" });
  await fails(sent, (error) => {
    assert.equal(error.code, "rejected");
    assert.equal(error.message, "ME Pass did not sign: User rejected");
    assert.doesNotMatch(error.raw ?? "", /secret-session/);
    return true;
  });
});

test("ME Pass: a host error with a string code is a refusal naming the code", async () => {
  const fake = fakeHost(undefined, { address: ADDRESS });
  const wallet = await mepass(fake.host, { signTimeoutMs: 1_000 });
  const sent = wallet.submit(PROBE, { whoami: {} }, []);
  await fake.answerNext("sendAuthSign", { result: false, code: "APP_BRIDGE_ERROR", message: "App Bridge call failed." });
  await fails(sent, (error) => error.code === "rejected" && error.message === "ME Pass did not sign: App Bridge call failed. (code APP_BRIDGE_ERROR)");
});

test("ME Pass: an unknown answer shape says what txnData was and keeps the raw answer", async () => {
  const fake = fakeHost(undefined, { address: ADDRESS });
  const wallet = await mepass(fake.host, { signTimeoutMs: 1_000 });
  const sent = wallet.submit(PROBE, { whoami: {} }, []);
  await fake.answerNext("sendAuthSign", { authSignResult: "SUCCESS", txnData: { status: "ok" } });
  await fails(sent, (error) => error.code === "unknown_answer" && /keys status and no hash or signed transaction/.test(error.message) && /Shop sent nothing/.test(error.hint) && /"status":"ok"/.test(error.raw ?? ""));
});

test("ME Pass: the address times out quickly while a signature may take long", async () => {
  const fake = fakeHost();
  const options = { ...MAINNET, signTimeoutMs: 5_000, addressTimeoutMs: 20 };
  const started = Date.now();
  await fails(connectMePass(fake.host, options), (error) => error.code === "timeout" && /did not answer getUserInfo/.test(error.message));
  assert.ok(Date.now() - started < 2_000);
  // A failed answer is not kept: connecting again asks again.
  const connecting = connectMePass(fake.host, options);
  fake.answer(1, { address: ADDRESS });
  const wallet = await value(connecting);
  const signing = wallet.submit(PROBE, { whoami: {} }, []);
  await turn(60);
  await fake.answerNext("sendAuthSign", { authSignResult: "SUCCESS", txnData: HASH });
  assert.deepEqual(await signing, { ok: true, value: { hash: HASH } });
});

test("ME Pass: getUserInfo is read for the address only and refuses a non-address", async () => {
  const fake = fakeHost();
  const asked = connectMePass(fake.host, MAINNET);
  fake.answer(0, { result: true, address: "not-an-address", token: "abc", nation: "KEN" });
  await fails(asked, (error) => error.code === "unknown_answer" && !/KEN|"abc"/.test(error.raw ?? ""));
  assert.deepEqual(addressFromUserInfo({ address: ` ${ADDRESS} `, nation: "KEN" }), { ok: true, value: ADDRESS });
  await fails(addressFromUserInfo({ result: false, code: "APP_BRIDGE_ERROR" }), (error) => error.code === "unavailable" && /APP_BRIDGE_ERROR/.test(error.message));
});

/* ---------------------------------------------------------------- the bridge */

test("bridge: a late answer after a timeout is traced as late, and an answer with no call as unmatched", async () => {
  const fake = fakeHost();
  const bridge = new MePassBridge(fake.host, channelOf(fake.host), { appName: "Shop", timeoutMs: 20 });
  const lines = traced(bridge);
  await fails(bridge.call("sendAuthSign", { type: "MsgExecuteContract" }), (error) => error.code === "timeout" && /Shop sent nothing and will not send a signature that arrives after this/.test(error.hint));
  fake.answer(0, { authSignResult: "SUCCESS", txnData: HASH });
  fake.meConnect({ method: "getUserInfo", params: { methodId: "/someone-else", address: ADDRESS } });
  fake.meConnect({ type: "MeShare" });
  fake.meConnect("not json at all");
  assert.deepEqual(
    lines.map((line) => line.kind),
    ["sent", "timeout", "late_answer", "unmatched", "host_event", "unmatched"],
  );
  assert.equal(lines[2]?.method, "sendAuthSign");
  assert.match(lines[2]?.raw ?? "", new RegExp(HASH));
});

test("bridge: a channel whose promise rejects, or that throws, fails the call at once as unavailable", async () => {
  const rejecting = fakeHost(() => Promise.reject(new Error("no handler jsToApp")));
  const bridge = new MePassBridge(rejecting.host, channelOf(rejecting.host), { appName: "Shop", timeoutMs: 5_000 });
  const lines = traced(bridge);
  const started = Date.now();
  await fails(bridge.call("getUserInfo"), (error) => error.code === "unavailable" && /no handler jsToApp/.test(error.message));
  assert.ok(Date.now() - started < 1_000);
  assert.ok(lines.some((line) => line.kind === "post_failed"));

  const throwing = fakeHost(() => {
    throw new Error("bridge gone");
  });
  const other = new MePassBridge(throwing.host, channelOf(throwing.host), { appName: "Shop", timeoutMs: 5_000 });
  await fails(other.call("getUserInfo"), (error) => error.code === "unavailable" && /bridge gone/.test(error.message));
});

test("bridge: only the allow-listed methods are ever posted; login and personal-data methods are refused", async () => {
  assert.deepEqual([...MEPASS_METHODS], ["getUserInfo", "sendAuthSign", "openLink", "closeMiniApp"]);
  const fake = fakeHost();
  const bridge = new MePassBridge(fake.host, channelOf(fake.host), { appName: "Shop", timeoutMs: 50 });
  for (const method of ["createMiniappAuthCode", "userAuthInfo", "authSign", "loginExpired"]) {
    await fails(bridge.call(method), (error) => error.code === "unsupported");
  }
  assert.equal(fake.sent.length, 0);
});

test("bridge: an answer with no methodId, under the legacy authSign name, settles the one open sendAuthSign", async () => {
  const fake = fakeHost();
  const bridge = new MePassBridge(fake.host, channelOf(fake.host), { appName: "Shop", timeoutMs: 1_000 });
  const pending = bridge.call("sendAuthSign", {});
  fake.meConnect({ method: "authSign", params: { authSignResult: "SUCCESS", txnData: HASH } });
  assert.equal((await value(pending)).txnData, HASH);
});

test("bridge trace masks the session token and personal fields, word for word otherwise", async () => {
  const fake = fakeHost();
  const bridge = new MePassBridge(fake.host, channelOf(fake.host), { appName: "Shop", timeoutMs: 1_000 });
  const lines = traced(bridge);
  const asked = bridge.call("getUserInfo");
  fake.answer(0, { result: true, token: "FAKE-SESSION-TOKEN-0123", way: "IOS", langH5: "en_US", address: ADDRESS, nation: "KEN", authNation: "KEN", authStatus: "ADVANCED_AUTH", inviteCode: "XYZ123", level: "2" });
  await asked;
  const answer = lines.find((line) => line.kind === "answer")?.raw ?? "";
  for (const secret of ["FAKE-SESSION-TOKEN-0123", "KEN", "ADVANCED_AUTH", "XYZ123"]) assert.doesNotMatch(answer, new RegExp(secret));
  assert.match(answer, /<masked: 23 characters>/);
  assert.match(answer, new RegExp(ADDRESS));
  assert.match(answer, /"way":"IOS"/);
  assert.equal(maskBridgeText('{"a":1}'), '{"a":1}');
  assert.equal(maskBridgeText('{"accessToken":"abcd", broken'), '{"accessToken":"<masked: 4 characters>", broken');
});

test("one shared bridge per window, and its trace reaches every listener", async () => {
  const fake = fakeHost();
  const first = sharedBridge(fake.host);
  assert.ok(first !== undefined);
  assert.equal(sharedBridge(fake.host), first);
  assert.equal(sharedBridge({}), undefined);
  const seen = [];
  const stop = observeSharedBridges((entry) => seen.push(entry));
  const connecting = connectMePass(fake.host, MAINNET);
  fake.answer(0, { address: ADDRESS });
  assert.equal((await value(connecting)).address, ADDRESS);
  stop();
  assert.deepEqual(seen.map((line) => line.kind), ["sent", "answer"]);
});

/* ---------------------------------------------------------------- other answer shapes, and signed bytes */

test("readSignAnswer finds a hash nested in txnData or beside it, under any of the usual names", () => {
  assert.equal(readSignAnswer({ authSignResult: "SUCCESS", txnData: { tx_response: { txhash: HASH } } }).outcome, "sent");
  assert.equal(readSignAnswer({ authSignResult: "SUCCESS", txnData: JSON.stringify({ result: { transaction_hash: HASH.toLowerCase() } }) }).outcome, "sent");
  const beside = readSignAnswer({ result: true, authSignResult: "SUCCESS", txHash: HASH });
  assert.equal(beside.outcome, "sent");
  assert.match(beside.outcome === "sent" ? beside.txnData.words : "", /no txnData in the answer; the answer's own txHash field/);
  // The methodId is never mistaken for anything.
  assert.equal(readSignAnswer({ result: true, authSignResult: "SUCCESS", methodId: HASH }).outcome, "unknown");
});

const TXRAW = Buffer.from(FIELD.txRaw, "base64");

test("readSignAnswer reads ME Pass's real answer as a signed transaction it did not send, with the hash it lands under", () => {
  const read = readSignAnswer({ methodId: "", authSignResult: "SUCCESS", txnData: FIELD.txnData });
  assert.equal(read.outcome, "signed");
  if (read.outcome !== "signed") return;
  assert.equal(read.txHash, FIELD.hash);
  assert.equal(read.parts.signatures.length, 1);
  assert.equal(read.parts.signatures[0]?.length, 64);
  assert.equal(Buffer.from(read.reading.txBytes).toString("base64"), FIELD.txRaw);
  assert.equal(read.reading.messages[0]?.contract, FIELD.contract);
  assert.equal(read.txnData.kind, "signed_parts");
  assert.match(read.txnData.words, /^JSON text: body_bytes, auth_info_bytes and signatures: a signed transaction \(1 signature\) that ME Pass did not send$/);
  // The same transaction as TxRaw bytes, bare or in a tx_bytes field, reads the same.
  for (const txnData of [FIELD.txRaw, TXRAW.toString("hex"), { tx_bytes: FIELD.txRaw }, JSON.stringify({ signedTx: FIELD.txRaw })]) {
    const other = readSignAnswer({ authSignResult: "SUCCESS", txnData });
    assert.equal(other.outcome, "signed", JSON.stringify(txnData).slice(0, 40));
    assert.equal(other.outcome === "signed" ? other.txHash : "", FIELD.hash);
  }
  // Parts that are not base64, or bytes that are not a transaction, are never sent.
  assert.equal(readSignAnswer({ authSignResult: "SUCCESS", txnData: { body_bytes: "%%%", auth_info_bytes: "AA==", signatures: [] } }).outcome, "unknown");
  assert.equal(readSignAnswer({ authSignResult: "SUCCESS", txnData: Buffer.from(new Uint8Array(200).fill(0xff)).toString("base64") }).outcome, "unknown");
  // FAIL with the same fields is still a refusal.
  assert.equal(readSignAnswer({ authSignResult: "FAIL", txnData: FIELD.txnData }).outcome, "refused");
});

/** A fake RPC: answers broadcast_tx_sync per URL. */
function fakeRpc(answers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    const answer = answers[url] ?? { status: 404, body: "no" };
    if (answer.fail === true) throw new Error("network down");
    return { status: answer.status ?? 200, text: async () => (typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body)) };
  };
  return { calls, fetchImpl };
}

const MAINNET_RPC = { network: "mainnet", rpcUrl: MAINNET.rpcUrl };
const ACCEPTED = { network: "mainnet", accepted: true, code: 0, log: "", hash: FIELD.hash };

test("broadcast: sends the exact bytes once per hash; code 0 and an already-known transaction count as accepted, silence as unknown", async () => {
  const rpc = fakeRpc({ [MAINNET_RPC.rpcUrl]: { body: { jsonrpc: "2.0", id: 1, result: { code: 0, log: "", hash: FIELD.hash } } } });
  const sent = new Map();
  const first = broadcastOnce(FIELD.hash, TXRAW, MAINNET_RPC, rpc.fetchImpl, sent);
  const second = broadcastOnce(FIELD.hash.toLowerCase(), TXRAW, MAINNET_RPC, rpc.fetchImpl, sent);
  assert.equal(first.repeat, false);
  assert.equal(second.repeat, true);
  assert.equal(await first.result, await second.result);
  assert.deepEqual(rpc.calls.map((call) => [call.url, call.body.method, call.body.params.tx]), [[MAINNET_RPC.rpcUrl, "broadcast_tx_sync", FIELD.txRaw]]);
  assert.deepEqual(await first.result, ACCEPTED);
  assert.equal(broadcastWords([await first.result]), "Mainnet: accepted (code 0)");

  const known = await broadcastOne(TXRAW, MAINNET_RPC, fakeRpc({ [MAINNET_RPC.rpcUrl]: { body: { result: { code: 19, log: "tx already exists in cache" } } } }).fetchImpl);
  assert.equal(known.accepted, true);
  const down = await broadcastOne(TXRAW, MAINNET_RPC, fakeRpc({ [MAINNET_RPC.rpcUrl]: { fail: true } }).fetchImpl);
  assert.deepEqual([down.accepted, down.unanswered], [false, true]);
  assert.match(broadcastWords([down]), /^Mainnet: no answer the node did not answer: network down$/);
  const gateway = await broadcastOne(TXRAW, MAINNET_RPC, fakeRpc({ [MAINNET_RPC.rpcUrl]: { status: 502, body: "bad gateway" } }).fetchImpl);
  assert.deepEqual([gateway.accepted, gateway.unanswered], [false, true]);
  const limited = await broadcastOne(TXRAW, MAINNET_RPC, fakeRpc({ [MAINNET_RPC.rpcUrl]: { status: 429, body: { error: { message: "too many requests" } } } }).fetchImpl);
  assert.deepEqual([limited.accepted, limited.unanswered], [false, undefined]);
  const refused = await broadcastOne(TXRAW, MAINNET_RPC, fakeRpc({ [MAINNET_RPC.rpcUrl]: { body: { result: { code: 32, log: "account sequence mismatch, expected 3, got 2" } } } }).fetchImpl);
  assert.deepEqual([refused.accepted, refused.code], [false, 32]);
});

/** A wallet for the field fixture's address, over a fake container, with a recording broadcaster. */
async function fieldWallet(result = ACCEPTED, options = {}) {
  const fake = fakeHost(undefined, { address: FIELD.sender });
  const sent = [];
  const bridge = new MePassBridge(fake.host, channelOf(fake.host), { appName: "Shop", timeoutMs: 1_000 });
  const lines = traced(bridge);
  const wallet = await mepass(fake.host, {
    ...options,
    bridge,
    send: async (hash, bytes) => {
      sent.push({ hash, bytes });
      return result;
    },
  });
  return { fake, sent, wallet, lines };
}

test("ME Pass: the real three-message answer is checked, sent once, and its hash given to onHash", async () => {
  const { fake, sent, wallet, lines } = await fieldWallet();
  const hashes = [];
  const signing = wallet.submit(FIELD.contract, { whoami: {} }, [], { onHash: (hash) => hashes.push(hash) });
  for (let tries = 0; tries < 100 && !fake.sent.some((request) => request.method === "sendAuthSign"); tries += 1) await turn(1);
  for (const message of FIELD_ANSWERS) fake.meConnect(message);
  assert.deepEqual(await signing, { ok: true, value: { hash: FIELD.hash } });
  assert.deepEqual(hashes, [FIELD.hash]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.hash, FIELD.hash);
  assert.equal(Buffer.from(sent[0]?.bytes ?? []).toString("base64"), FIELD.txRaw);
  // The call asked for exactly what was checked.
  const call = fake.sent.find((request) => request.method === "sendAuthSign");
  assert.deepEqual([call?.params.contract, call?.params.msg, call?.params.funds], [FIELD.contract, { whoami: {} }, []]);
  // The answer settles the call once; the two repeats are logged and ignored.
  const kinds = lines.filter((line) => line.method === "sendAuthSign").map((line) => line.kind);
  assert.deepEqual(kinds, ["sent", "answer", "duplicate", "duplicate"]);
  assert.match(lines.find((line) => line.kind === "answer" && line.method === "sendAuthSign")?.note ?? "", /no methodId in the answer; matched by method/);
  assert.match(lines.filter((line) => line.kind === "duplicate")[1]?.note ?? "", /the same answer again \(sent as sendAuthSignEncryption\)/);
});

test("ME Pass: after a timeout, signing again works even when ME Pass signs the very same bytes, and they are sent once", async () => {
  const fake = fakeHost(undefined, { address: FIELD.sender });
  const bridge = new MePassBridge(fake.host, channelOf(fake.host), { appName: "Shop", timeoutMs: 30 });
  const lines = traced(bridge);
  const sent = [];
  const wallet = await mepass(fake.host, { bridge, signTimeoutMs: 30, send: async (hash) => (sent.push(hash), ACCEPTED) });
  await fails(wallet.submit(FIELD.contract, { whoami: {} }, []), (error) => error.code === "timeout");
  // The person approves after the timeout: logged as late, never sent.
  for (const message of FIELD_ANSWERS) fake.meConnect(message);
  assert.equal(sent.length, 0);
  await turn(5);
  // Nothing was sent, so the sequence did not move and ME Pass may sign the same bytes again: the new call takes them.
  const again = wallet.submit(FIELD.contract, { whoami: {} }, []);
  for (let tries = 0; tries < 100 && fake.sent.filter((request) => request.method === "sendAuthSign").length < 2; tries += 1) await turn(1);
  for (const message of FIELD_ANSWERS) fake.meConnect(message);
  assert.deepEqual(await again, { ok: true, value: { hash: FIELD.hash } });
  assert.deepEqual(sent, [FIELD.hash]);
  assert.deepEqual(
    lines.filter((line) => line.method === "sendAuthSign").map((line) => line.kind),
    ["sent", "timeout", "late_answer", "duplicate", "duplicate", "sent", "answer", "duplicate", "duplicate"],
  );
});

test("broadcast: a definite refusal sent nothing, so the same bytes may be sent again; an accepted or unanswered send never is", async () => {
  const sent = new Map();
  const refusing = fakeRpc({ [MAINNET_RPC.rpcUrl]: { status: 429, body: { error: { message: "too many broadcasts" } } } });
  assert.equal((await broadcastOnce(FIELD.hash, TXRAW, MAINNET_RPC, refusing.fetchImpl, sent).result).accepted, false);
  await turn();
  const accepting = fakeRpc({ [MAINNET_RPC.rpcUrl]: { body: { result: { code: 0, log: "" } } } });
  const retry = broadcastOnce(FIELD.hash, TXRAW, MAINNET_RPC, accepting.fetchImpl, sent);
  assert.equal(retry.repeat, false);
  assert.equal((await retry.result).accepted, true);
  await turn();
  assert.equal(broadcastOnce(FIELD.hash, TXRAW, MAINNET_RPC, accepting.fetchImpl, sent).repeat, true);
  assert.equal(accepting.calls.length, 1);
  const silent = new Map();
  await broadcastOnce(FIELD.hash, TXRAW, MAINNET_RPC, fakeRpc({ [MAINNET_RPC.rpcUrl]: { fail: true } }).fetchImpl, silent).result;
  await turn();
  assert.equal(broadcastOnce(FIELD.hash, TXRAW, MAINNET_RPC, accepting.fetchImpl, silent).repeat, true);
});

test("ME Pass: a signed transaction that is not the call asked for is refused and never sent", async () => {
  for (const [contract, msg, funds, words] of [
    [PROBE, { whoami: {} }, [], /the contract is me1tqww.*, not me1yg60/],
    [FIELD.contract, { whoami: { as: "someone" } }, [], /the message is \{"whoami":\{\}\}, not \{"whoami":\{"as":"someone"\}\}/],
    [FIELD.contract, { whoami: {} }, [{ denom: "umec", amount: "5" }], /the funds are none, not 5 umec/],
  ]) {
    const { fake, sent, wallet } = await fieldWallet();
    const signing = wallet.submit(contract, msg, [...funds]);
    await fake.answerNext("sendAuthSign", { authSignResult: "SUCCESS", txnData: FIELD.txnData });
    await fails(signing, (error) => {
      assert.equal(error.code, "not_what_was_asked");
      assert.match(error.message, /^ME Pass signed something other than the call Shop asked for, so Shop did not send it: /);
      assert.match(error.message, words);
      assert.match(error.hint, /Nothing was sent/);
      assert.equal(error.txHash, undefined);
      return true;
    });
    assert.equal(sent.length, 0);
  }
  // Signed by someone other than the address ME Pass shares.
  const fake = fakeHost(undefined, { address: ADDRESS });
  const sent = [];
  const wallet = await mepass(fake.host, { signTimeoutMs: 1_000, send: async (hash) => (sent.push(hash), ACCEPTED) });
  const signing = wallet.submit(FIELD.contract, { whoami: {} }, []);
  await fake.answerNext("sendAuthSign", { authSignResult: "SUCCESS", txnData: FIELD.txnData });
  await fails(signing, (error) => error.code === "not_what_was_asked" && /the sender is me1gvtx.*signing key belongs to me1gvtx/.test(error.message));
  assert.equal(sent.length, 0);
});

test("ME Pass: a node that refuses the checked transaction is worded as nothing sent; silence is followed by hash", async () => {
  const refusing = await fieldWallet({ network: "mainnet", accepted: false, code: 32, log: "account sequence mismatch, expected 3, got 2", hash: undefined });
  const hashes = [];
  const refused = refusing.wallet.submit(FIELD.contract, { whoami: {} }, [], { onHash: (hash) => hashes.push(hash) });
  await refusing.fake.answerNext("sendAuthSign", { authSignResult: "SUCCESS", txnData: FIELD.txnData });
  await fails(refused, (error) => {
    assert.equal(error.code, "refused_by_chain");
    assert.equal(error.message, "ME Network refused the signed transaction before it entered a block: account sequence mismatch, expected 3, got 2 (code 32)");
    assert.match(error.hint, /Another transaction from this address was still waiting\. Nothing was sent and no fee was spent/);
    assert.equal(error.txHash, undefined);
    return true;
  });
  assert.deepEqual(hashes, [FIELD.hash], "the hash is known, and kept, before the node is asked");
  hashes.length = 0;

  const silent = await fieldWallet({ network: "mainnet", accepted: false, unanswered: true, code: undefined, log: "the node did not answer: network down", hash: undefined });
  const followed = silent.wallet.submit(FIELD.contract, { whoami: {} }, [], { onHash: (hash) => hashes.push(hash) });
  await silent.fake.answerNext("sendAuthSign", { authSignResult: "SUCCESS", txnData: FIELD.txnData });
  assert.deepEqual(await followed, { ok: true, value: { hash: FIELD.hash } });
  assert.deepEqual(hashes, [FIELD.hash]);
  assert.equal(silent.sent.length, 1);

  // A plain hash means ME Pass sent it: it is never sent again.
  const plain = await fieldWallet();
  const hashed = plain.wallet.submit(FIELD.contract, { whoami: {} }, []);
  await plain.fake.answerNext("sendAuthSign", { authSignResult: "SUCCESS", txnData: HASH });
  assert.deepEqual(await hashed, { ok: true, value: { hash: HASH } });
  assert.equal(plain.sent.length, 0);

  // A cancel: nothing signed, nothing sent.
  const cancelled = await fieldWallet();
  const declined = cancelled.wallet.submit(FIELD.contract, { whoami: {} }, []);
  await cancelled.fake.answerNext("sendAuthSign", { authSignResult: "CANCEL" });
  await fails(declined, (error) => error.code === "rejected" && /Nothing was sent/.test(error.hint));
  assert.equal(cancelled.sent.length, 0);
});

test("ME Pass: onHash is told before the transaction is sent, waited for, and stops it by throwing", async () => {
  const { fake, sent, wallet } = await fieldWallet();
  const order = [];
  const onHash = async (hash) => {
    await turn(5);
    order.push([hash, sent.length]);
  };
  const signing = wallet.submit(FIELD.contract, { whoami: {} }, [], { onHash });
  await fake.answerNext("sendAuthSign", { authSignResult: "SUCCESS", txnData: FIELD.txnData });
  await value(signing);
  assert.deepEqual(order, [[FIELD.hash, 0]]);
  assert.equal(sent.length, 1);

  for (const failing of [() => { throw new Error("storage is full"); }, async () => { throw new Error("storage is full"); }]) {
    const unsent = await fieldWallet();
    const refused = unsent.wallet.submit(FIELD.contract, { whoami: {} }, [], { onHash: failing });
    await unsent.fake.answerNext("sendAuthSign", { authSignResult: "SUCCESS", txnData: FIELD.txnData });
    await fails(refused, (error) => error.code === "not_recorded" && /was not sent/.test(error.message) && /storage is full/.test(error.raw) && error.txHash === undefined);
    assert.equal(unsent.sent.length, 0);
  }
});

test("ME Pass: when it sent the transaction itself, what onHash throws changes nothing", async (t) => {
  const printed = t.mock.method(console, "error", () => undefined);
  const { fake, wallet } = await fieldWallet();
  const signing = wallet.submit(FIELD.contract, { whoami: {} }, [], { onHash: () => { throw new Error("a bug in the page"); } });
  await fake.answerNext("sendAuthSign", { authSignResult: "SUCCESS", txnData: HASH });
  assert.deepEqual(await signing, { ok: true, value: { hash: HASH } });
  await turn();
  assert.equal(printed.mock.callCount(), 1);
});

const sentBefore = (error) => error.code === "already_sent" && error.txHash === FIELD.hash && /takes it only once/.test(error.message) && !/memo/.test(error.hint);

test("ME Pass: a signed transaction the node already had is already_sent, so a reloaded page never takes it for a second one", async () => {
  const known = [
    { error: { code: -32603, message: "Internal error", data: "tx already exists in cache" } },
    { result: { code: 19, log: "tx already in mempool" } },
  ];
  for (const body of known) {
    const { fake, wallet } = await fieldWallet(await broadcastOne(TXRAW, MAINNET_RPC, fakeRpc({ [MAINNET_RPC.rpcUrl]: { body } }).fetchImpl));
    const signing = wallet.submit(FIELD.contract, { whoami: {} });
    await fake.answerNext("sendAuthSign", { authSignResult: "SUCCESS", txnData: FIELD.txnData });
    await fails(signing, sentBefore);
  }
});

test("ME Pass: a hash of something else than the call asked for is told apart once it is in a block", async () => {
  const execute = async (messages) => {
    const { fake, wallet } = await fieldWallet(ACCEPTED, { fetch: landedFetch(inBlock(HASH, messages)) });
    const executing = wallet.execute(FIELD.contract, { whoami: {} });
    await fake.answerNext("sendAuthSign", { authSignResult: "SUCCESS", txnData: HASH });
    return executing;
  };
  assert.equal((await value(execute([callIn(FIELD.sender, FIELD.contract, { whoami: {} })]))).height, 100);
  await fails(execute([callIn(FIELD.sender, PROBE, { whoami: {} })]), (error) => error.code === "other_call_in_block" && error.txHash === HASH && /the contract is me1yg60.*, not me1tqww/.test(error.message));
});

test("bridge: a signed answer that arrives after the timeout is logged as late, its repeats as repeats, and nothing settles", async () => {
  const fake = fakeHost();
  const bridge = new MePassBridge(fake.host, channelOf(fake.host), { appName: "Shop", timeoutMs: 20 });
  const lines = traced(bridge);
  await fails(bridge.call("sendAuthSign", { type: "MsgExecuteContract" }), (error) => error.code === "timeout");
  for (const message of FIELD_ANSWERS) fake.meConnect(message);
  assert.deepEqual(lines.map((line) => line.kind), ["sent", "timeout", "late_answer", "duplicate", "duplicate"]);
  assert.match(lines[2]?.note ?? "", /Shop neither reads nor sends it/);
});

test("readBridgeMessage keeps fields beside params, so a hash there is read", () => {
  const read = readBridgeMessage({ method: "sendAuthSign", txHash: HASH, params: { methodId: "/x", authSignResult: "SUCCESS" } });
  assert.ok(read !== undefined);
  assert.equal(read.answer["txHash"], HASH);
  assert.equal(readSignAnswer(read.answer).outcome, "sent");
  // params wins over a field of the same name outside it.
  assert.equal(readBridgeMessage({ method: "m", result: false, params: { result: true } })?.answer["result"], true);
});

test("readBridgeMessage flattens params and data from a string or an object", () => {
  assert.deepEqual(readBridgeMessage('{"method":"x","params":{"data":{"a":1},"b":2}}'), { method: "x", type: undefined, answer: { a: 1, data: { a: 1 }, b: 2 } });
  assert.deepEqual(readBridgeMessage({ type: "MeShare" }), { method: undefined, type: "MeShare", answer: { type: "MeShare" } });
  assert.equal(readBridgeMessage("not json"), undefined);
});

test("txnData is read strictly: a hash, a JSON hash field, or a signed transaction hashed; never a guess", () => {
  const hashOf = (txnData) => readTxnData(txnData).hash;
  assert.equal(hashOf(HASH), HASH);
  assert.equal(hashOf(`0x${HASH.toLowerCase()}`), HASH);
  assert.equal(hashOf({ txhash: HASH }), HASH);
  assert.equal(hashOf(JSON.stringify({ transactionHash: `0x${HASH}` })), HASH);
  assert.equal(hashOf(FIELD.txRaw), sha256Hex(TXRAW));
  assert.equal(hashOf(TXRAW.toString("hex")), FIELD.hash);
  assert.equal(hashOf(FIELD.txnData), FIELD.hash);
  // Long bytes that are not a transaction are not read as one.
  const junk = Buffer.from(new Uint8Array(200).fill(0xff)).toString("base64");
  for (const bad of [undefined, null, "", "ok", "1234", { foo: "bar" }, "abcd".repeat(8), junk]) assert.equal(hashOf(bad), undefined);
});

test("ME Pass: one getUserInfo per page, then exactly the call asked for", async () => {
  const fake = fakeHost();
  const both = Promise.all([connectMePass(fake.host, MAINNET), connectMePass(fake.host, MAINNET)]);
  fake.answer(0, { address: ADDRESS, authStatus: 2 });
  const [wallet, again] = (await both).map((connected) => connected.value);
  assert.deepEqual([wallet.address, again.address], [ADDRESS, ADDRESS]);
  assert.deepEqual([wallet.kind, wallet.network, wallet.supports.feeGranter, wallet.supports.anyMessage, wallet.submitMessages], ["mepass", "mainnet", false, false, undefined]);
  const sent = wallet.submit(PROBE, { whoami: {} });
  assert.equal(fake.sent.length, 2, "one getUserInfo for both connections, and the call");
  const { method, params } = fake.sent[1];
  assert.equal(method, "sendAuthSign");
  assert.match(params.methodId, /^\/shop-sendAuthSign-/);
  assert.deepEqual({ ...params, methodId: undefined }, { method: "sendAuthSign", methodId: undefined, type: "MsgExecuteContract", contract: PROBE, msg: { whoami: {} }, funds: [] });
  fake.answer(1, { authSignResult: true, txnData: HASH.toLowerCase() });
  assert.deepEqual(await sent, { ok: true, value: { hash: HASH } });
});

test("ME Pass: silence is a timeout worded for the person", async () => {
  const wallet = await mepass(fakeHost(undefined, { address: ADDRESS }).host, { signTimeoutMs: 20 });
  await fails(wallet.submit(PROBE, { whoami: {} }), (error) => error.code === "timeout" && /ME Pass did not answer/.test(error.message));
});

test("ME Pass: what it cannot do is refused before it is asked, and so is a call that cannot be right", async () => {
  const fake = fakeHost(undefined, { address: ADDRESS });
  const wallet = await mepass(fake.host, {});
  await fails(wallet.submit(PROBE, { whoami: {} }, [], { feeGranter: ADDRESS }), (error) => error.code === "unsupported" && /cannot name another payer/.test(error.message));
  await fails(wallet.submit(PROBE, { whoami: {} }, [], { memo: "hi" }), (error) => error.code === "unsupported" && /takes no memo/.test(error.message));
  await fails(wallet.submit("me1nope", { whoami: {} }), (error) => error.code === "bad_input" && /not a contract address/.test(error.message));
  await fails(wallet.submit(PROBE, { amount: 5n }), (error) => error.code === "bad_input" && /Write whole numbers as strings/.test(error.message));
  await fails(wallet.submit(PROBE, "whoami"), (error) => error.code === "bad_input" && /not a JSON object/.test(error.message));
  await fails(wallet.submit(PROBE, { whoami: {} }, [{ denom: "umec", amount: "-1" }]), (error) => error.code === "bad_input" && /funds/.test(error.message));
  assert.deepEqual(fake.sent.map((request) => request.method), ["getUserInfo"]);
});

test("ME Pass: outside the app, and on Testnet, connecting says why not", async () => {
  await fails(connectMePass({}, MAINNET), (error) => error.code === "unavailable" && error.hint === "Open Shop from ME Pass to sign with it.");
  const fake = fakeHost(undefined, { address: ADDRESS });
  await fails(connectMePass(fake.host, { network: "testnet" }), (error) => error.code === "wrong_network" && /Mainnet only/.test(error.message));
  assert.equal(fake.sent.length, 0);
});

test("ME Pass: an app that gives no name is this app in every sentence", async () => {
  const fake = fakeHost(undefined, { address: ADDRESS });
  const wallet = await mepass(fake.host, { appName: undefined });
  const signing = wallet.submit(FIELD.contract, { whoami: {} });
  assert.match(fake.sent[1].params.methodId, /^\/app-sendAuthSign-/);
  await fake.answerNext("sendAuthSign", { authSignResult: "SUCCESS", txnData: FIELD.txnData });
  await fails(signing, (error) => /other than the call this app asked for, so this app did not send it/.test(error.message));
  const odd = wallet.submit(FIELD.contract, { whoami: {} });
  await fake.answerNext("sendAuthSign", { authSignResult: "SUCCESS", txnData: "ok" });
  await fails(odd, (error) => /^This app sent nothing\./.test(error.hint));
});

test("ME Pass: execute sends to the network's RPC once and waits for the block", async () => {
  const fake = fakeHost(undefined, { address: FIELD.sender });
  const asked = [];
  const wallet = await mepass(fake.host, {
    fetch: async (url, init) => {
      const path = decodeURIComponent(url.replace("https://shop.example/api/me-chain", ""));
      asked.push(path);
      const events = [{ type: "wasm", attributes: [{ key: "tier", value: "2" }] }];
      const landed = inBlock(FIELD.hash, [callIn(FIELD.sender, FIELD.contract, { whoami: {} })], { height: "16551701", events });
      const body = path === "/rpc" ? { result: { code: 0, log: "", hash: FIELD.hash }, method: JSON.parse(init.body).method } : path.includes("?events=") ? { total: "1", tx_responses: [{}] } : landed;
      return { status: 200, text: async () => JSON.stringify(body) };
    },
  });
  const executing = wallet.execute(FIELD.contract, { whoami: {} });
  for (let tries = 0; tries < 100 && fake.sent.length < 2; tries += 1) await turn(1);
  for (const message of FIELD_ANSWERS) fake.meConnect(message);
  const landed = await value(executing);
  assert.deepEqual([landed.hash, landed.height], [FIELD.hash, 16_551_701]);
  assert.deepEqual(asked, ["/rpc", `/rest/cosmos/tx/v1beta1/txs?events=tx.hash='${FIELD.hash}'`, `/rest/cosmos/tx/v1beta1/txs/${FIELD.hash}`]);
  // The same bytes once more on this page: not a second call, and not sent.
  await turn(5);
  const again = wallet.execute(FIELD.contract, { whoami: {} });
  await fake.answerNext("sendAuthSign", { authSignResult: "SUCCESS", txnData: FIELD.txnData });
  await fails(again, sentBefore);
  assert.equal(asked.length, 3);
});

test("bridge: an answer without a methodId is matched by method, to the oldest open call of that method", async () => {
  const bridge = new MePassBridge({}, { name: "fake", post: () => undefined }, { timeoutMs: 1_000 });
  const pending = bridge.call("getUserInfo");
  bridge.receive({ method: "getUserInfo", params: JSON.stringify({ address: ADDRESS }) });
  assert.equal((await value(pending)).address, ADDRESS);
  const first = bridge.call("getUserInfo");
  const second = bridge.call("getUserInfo");
  bridge.receive({ method: "getUserInfo", params: { methodId: "", address: ADDRESS } });
  bridge.receive({ method: "getUserInfo", params: { methodId: "", address: "me1other" } });
  assert.equal((await value(first)).address, ADDRESS);
  assert.equal((await value(second)).address, "me1other");
});

test("bridge: MeConnect wraps a handler that was already there", () => {
  const calls = [];
  const host = { MeConnect: (message) => calls.push(message) };
  new MePassBridge(host, { name: "fake", post: () => undefined });
  host.MeConnect({ type: "MeShare" });
  assert.deepEqual(calls, [{ type: "MeShare" }]);
});

test("the way out and links: ME Pass is asked, a refusal is an error to fall back from, and silence on a link counts as opened", async () => {
  const fake = fakeHost();
  const closing = closeMiniApp(fake.host);
  assert.equal(fake.sent[0].method, "closeMiniApp");
  fake.answer(0, { result: true });
  assert.deepEqual(await closing, { ok: true, value: undefined });
  const refused = openOutside("https://example.org/a", fake.host);
  assert.deepEqual([fake.sent[1].params.type, fake.sent[1].params.url], ["external", "https://example.org/a"]);
  fake.answer(1, { result: false, message: "blocked" });
  await fails(refused, (error) => error.code === "rejected" && /blocked/.test(error.message));
  await fails(openOutside("https://example.org/a", {}), (error) => error.code === "unavailable");
  // ME Pass may open the link and never answer.
  const silent = fakeHost();
  const bridge = sharedBridge(silent.host);
  bridge.call = async () => ({ ok: false, error: { code: "timeout" } });
  assert.deepEqual(await openOutside("https://example.org/a", silent.host), { ok: true, value: undefined });
});
