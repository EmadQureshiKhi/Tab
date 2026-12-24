/**
 * Tab inside ME Pass, against fakes of the container: how a signature answer
 * is read (SUCCESS, FAIL, host errors, odd `txnData`), timeouts per method,
 * late and unmatched answers, a channel that refuses, the method allow-list,
 * masking of secrets and personal fields, the persisted log, the diagnostics
 * page's pure pieces and views, and the connect screen's per-wallet state.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import { sha256Hex } from "@trytabai/explain";

import { ConnectView } from "../components/app/screens/connect";
import { MePassView, readUserInfo, type MePassViewProps } from "../components/app/screens/mepass";
import type { DetectedSigner } from "../src/signer/detect";
import {
  addressFromUserInfo,
  readBridgeMessage,
  maskBridgeText,
  MEPASS_METHODS,
  MePassBridge,
  mepassSigner,
  observeSharedBridges,
  readSignAnswer,
  readTxnData,
  sharedBridge,
  type BridgeTraceEntry,
} from "../src/signer/mepass";
import { lineFromTrace, logText, MEPASS_LOG_KEY, MEPASS_LOG_MAX_LINES, MePassLog, type LogStorage } from "../src/signer/mepass-log";
import { broadcastOnce, broadcastOne, broadcastWords, type BroadcastFetch, type BroadcastResult } from "../src/signer/mepass-broadcast";
import { channelPresence, maskedQuery, opensNewWindow, timeoutSeconds, txFacts } from "../src/signer/mepass-host";
import { SignerError } from "../src/signer/types";

const ADDRESS = "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq";
const PROBE = "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z";
const HASH = "DFFE0BCA48DA1727BF366654EBF82CF1B0DBC8986D0CD556BA3A714D3C748450";
const html = (node: React.ReactElement) => renderToStaticMarkup(node).replace(/<!-- -->/g, "");
const noop = () => undefined;

/**
 * A real ME Pass 4.6.9 answer to sendAuthSign, from an iPhone: the
 * signed whoami on the Mainnet probe that landed as ED445DDD...260A. Public on
 * chain, so its signature is fine in a fixture.
 */
const FIELD = JSON.parse(readFileSync(new URL("../../../packages/chain/test/fixtures/mepass-signed.json", import.meta.url), "utf8")) as {
  hash: string;
  sender: string;
  contract: string;
  txnData: string;
  txRaw: string;
};
/** The three messages ME Pass sends after one approval, with the methodId it leaves empty. */
const FIELD_ANSWERS = ["sendAuthSign", "authSign", "sendAuthSignEncryption"].map((method) => JSON.stringify({ method, params: { methodId: "", authSignResult: "SUCCESS", txnData: FIELD.txnData } }));

/**
 * A fake container: records every posted string and answers through MeConnect
 * on request. With `address`, it answers getUserInfo at once with it.
 */
function fakeHost(post?: (payload: string) => unknown, options: { readonly address?: string } = {}) {
  const host: Record<string, unknown> = {};
  const sent: { method: string; params: Record<string, unknown> }[] = [];
  const answered = new Set<number>();
  const meConnect = (message: unknown) => (host["MeConnect"] as (m: unknown) => unknown)(message);
  const answer = (index: number, params: Record<string, unknown>, method?: string) => {
    answered.add(index);
    return meConnect(JSON.stringify({ method: method ?? sent[index]?.method, params: { methodId: sent[index]?.params["methodId"], ...params } }));
  };
  host["jsToApp"] = {
    postMessage: (payload: string) => {
      const request = JSON.parse(payload) as { method: string; params: Record<string, unknown> };
      sent.push(request);
      const returned = post?.(payload);
      if (options.address !== undefined && request.method === "getUserInfo") answer(sent.length - 1, { result: true, address: options.address });
      return returned;
    },
  };
  /** Waits for the next unanswered call of `method` (the signer reads the address first) and answers it. */
  const answerNext = async (method: string, params: Record<string, unknown>) => {
    const open = () => sent.findIndex((request, index) => request.method === method && !answered.has(index));
    for (let tries = 0; tries < 100 && open() < 0; tries += 1) await new Promise((done) => setTimeout(done, 1));
    assert.ok(open() >= 0, `no ${method} call was posted`);
    return answer(open(), params);
  };
  return { host, sent, answer, answerNext, meConnect };
}

const traced = (bridge: MePassBridge) => {
  const lines: BridgeTraceEntry[] = [];
  bridge.observe((entry) => lines.push(entry));
  return lines;
};

const channelOf = (host: Record<string, unknown>) => ({
  name: "window.jsToApp",
  post: (payload: string) => (host["jsToApp"] as { postMessage: (p: string) => unknown }).postMessage(payload),
});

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
  assert.equal(readTxnData(FIELD.txRaw).hash, sha256Hex(txRaw).toUpperCase());
  assert.equal(readTxnData(txRaw.toString("hex")).kind, "hex_bytes");
  assert.equal(readTxnData(FIELD.txnData).kind, "signed_parts");
  assert.match(readTxnData(Buffer.from(new Uint8Array(200).fill(0xff)).toString("base64")).words, /200 bytes in base64 that are not a signed transaction/);
  assert.deepEqual(readTxnData({ txhash: HASH }), { kind: "object", words: "an object whose txhash field is a transaction hash", hash: HASH });
  assert.equal(readTxnData(JSON.stringify({ hash: `0x${HASH}` })).hash, HASH);
  assert.equal(readTxnData(undefined).kind, "missing");
  assert.match(readTxnData({ a: 1 }).words, /keys a and no hash or signed transaction/);
});

/* ---------------------------------------------------------------- the signer over a fake container */

test("ME Pass signer: a FAIL answer is a worded refusal with ME Pass's reason and the masked raw answer", async () => {
  const fake = fakeHost(undefined, { address: ADDRESS });
  const signer = mepassSigner(fake.host, { timeoutMs: 1_000 });
  const sent = signer.execute(PROBE, { whoami: {} }, []);
  await fake.answerNext("sendAuthSign", { result: true, authSignResult: "FAIL", message: "User rejected", token: "secret-session" });
  await assert.rejects(sent, (error: SignerError) => {
    assert.equal(error.code, "rejected");
    assert.equal(error.message, "ME Pass did not sign: User rejected");
    assert.doesNotMatch(error.raw ?? "", /secret-session/);
    return true;
  });
});

test("ME Pass signer: a host error with a string code is a refusal naming the code", async () => {
  const fake = fakeHost(undefined, { address: ADDRESS });
  const signer = mepassSigner(fake.host, { timeoutMs: 1_000 });
  const sent = signer.execute(PROBE, { whoami: {} }, []);
  await fake.answerNext("sendAuthSign", { result: false, code: "APP_BRIDGE_ERROR", message: "App Bridge call failed." });
  await assert.rejects(sent, (error: SignerError) => error.code === "rejected" && error.message === "ME Pass did not sign: App Bridge call failed. (code APP_BRIDGE_ERROR)");
});

test("ME Pass signer: an unknown answer shape says what txnData was and keeps the raw answer", async () => {
  const fake = fakeHost(undefined, { address: ADDRESS });
  const signer = mepassSigner(fake.host, { timeoutMs: 1_000 });
  const sent = signer.execute(PROBE, { whoami: {} }, []);
  await fake.answerNext("sendAuthSign", { authSignResult: "SUCCESS", txnData: { status: "ok" } });
  await assert.rejects(sent, (error: SignerError) => error.code === "unknown_answer" && /keys status and no hash or signed transaction/.test(error.message) && /Tab sent nothing/.test(error.hint) && /"status":"ok"/.test(error.raw ?? ""));
});

test("ME Pass signer: the address times out quickly while a signature may take long", async () => {
  const fake = fakeHost();
  const signer = mepassSigner(fake.host, { timeoutMs: 5_000, infoTimeoutMs: 20 });
  const started = Date.now();
  await assert.rejects(signer.address(), (error: SignerError) => error.code === "timeout" && /did not answer getUserInfo/.test(error.message));
  assert.ok(Date.now() - started < 2_000);
  const signing = signer.execute(PROBE, { whoami: {} }, []);
  // The signer reads the address again (the first read timed out) before it asks for a signature.
  for (let tries = 0; tries < 100 && fake.sent.length < 2; tries += 1) await new Promise((done) => setTimeout(done, 1));
  fake.answer(1, { address: ADDRESS });
  await new Promise((done) => setTimeout(done, 60));
  await fake.answerNext("sendAuthSign", { authSignResult: "SUCCESS", txnData: HASH });
  assert.deepEqual(await signing, { txHash: HASH });
});

test("ME Pass signer: getUserInfo is read for the address only and refuses a non-address", async () => {
  const fake = fakeHost();
  const signer = mepassSigner(fake.host, { timeoutMs: 1_000 });
  const asked = signer.address();
  fake.answer(0, { result: true, address: "not-an-address", token: "abc", nation: "KEN" });
  await assert.rejects(asked, (error: SignerError) => error.code === "unknown_answer" && !/KEN|"abc"/.test(error.raw ?? ""));
  assert.equal(addressFromUserInfo({ address: ` ${ADDRESS} `, nation: "KEN" }), ADDRESS);
  assert.throws(() => addressFromUserInfo({ result: false, code: "APP_BRIDGE_ERROR" }), (error: SignerError) => error.code === "unavailable" && /APP_BRIDGE_ERROR/.test(error.message));
});

/* ---------------------------------------------------------------- the bridge */

test("bridge: a late answer after a timeout is traced as late, and an answer with no call as unmatched", async () => {
  const fake = fakeHost();
  const bridge = new MePassBridge(fake.host, channelOf(fake.host), { timeoutMs: 20 });
  const lines = traced(bridge);
  await assert.rejects(bridge.call("sendAuthSign", { type: "MsgExecuteContract" }), (error: SignerError) => error.code === "timeout" && /Tab sent nothing and will not send a signature that arrives after this/.test(error.hint));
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
  const bridge = new MePassBridge(rejecting.host, channelOf(rejecting.host), { timeoutMs: 5_000 });
  const lines = traced(bridge);
  const started = Date.now();
  await assert.rejects(bridge.call("getUserInfo"), (error: SignerError) => error.code === "unavailable" && /no handler jsToApp/.test(error.message));
  assert.ok(Date.now() - started < 1_000);
  assert.ok(lines.some((line) => line.kind === "post_failed"));

  const throwing = fakeHost(() => {
    throw new Error("bridge gone");
  });
  const other = new MePassBridge(throwing.host, channelOf(throwing.host), { timeoutMs: 5_000 });
  await assert.rejects(other.call("getUserInfo"), (error: SignerError) => error.code === "unavailable" && /bridge gone/.test(error.message));
});

test("bridge: only the allow-listed methods are ever posted; login and personal-data methods are refused", async () => {
  assert.deepEqual([...MEPASS_METHODS], ["getUserInfo", "sendAuthSign", "openLink", "closeMiniApp"]);
  const fake = fakeHost();
  const bridge = new MePassBridge(fake.host, channelOf(fake.host), { timeoutMs: 50 });
  for (const method of ["createMiniappAuthCode", "userAuthInfo", "authSign", "loginExpired"]) {
    await assert.rejects(bridge.call(method as never), (error: SignerError) => error.code === "unavailable");
  }
  assert.equal(fake.sent.length, 0);
});

test("bridge: an answer with no methodId, under the legacy authSign name, settles the one open sendAuthSign", async () => {
  const fake = fakeHost();
  const bridge = new MePassBridge(fake.host, channelOf(fake.host), { timeoutMs: 1_000 });
  const pending = bridge.call("sendAuthSign", {});
  fake.meConnect({ method: "authSign", params: { authSignResult: "SUCCESS", txnData: HASH } });
  assert.equal((await pending)["txnData"], HASH);
});

test("bridge trace masks the session token and personal fields, word for word otherwise", async () => {
  const fake = fakeHost();
  const bridge = new MePassBridge(fake.host, channelOf(fake.host), { timeoutMs: 1_000 });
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
  const seen: BridgeTraceEntry[] = [];
  const stop = observeSharedBridges((entry) => seen.push(entry));
  const asked = mepassSigner(fake.host).address();
  fake.answer(0, { address: ADDRESS });
  assert.equal(await asked, ADDRESS);
  stop();
  assert.deepEqual(seen.map((line) => line.kind), ["sent", "answer"]);
});

/* ---------------------------------------------------------------- the log */

function memoryStorage(): LogStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value), removeItem: (key) => void data.delete(key) };
}

test("the log persists across page loads, is capped, ignores garbage and clears", () => {
  const storage = memoryStorage();
  const log = new MePassLog(storage);
  log.add(lineFromTrace({ at: 0, kind: "sent", method: "getUserInfo", methodId: "/tab-1", raw: '{"method":"getUserInfo"}', note: "through window.jsToApp" }));
  log.add(lineFromTrace({ at: 1_500, kind: "timeout", method: "getUserInfo", methodId: "/tab-1", afterMs: 1_500 }));
  const reloaded = new MePassLog(storage);
  assert.equal(reloaded.lines.length, 2);
  assert.equal(
    logText(reloaded.lines, ["header"]),
    [
      "# header",
      "1970-01-01T00:00:00.000Z [bridge] sent getUserInfo /tab-1 - through window.jsToApp",
      '    {"method":"getUserInfo"}',
      "1970-01-01T00:00:01.500Z [bridge] no answer (timeout) getUserInfo /tab-1 after 1.5 s",
    ].join("\n"),
  );
  for (let i = 0; i < MEPASS_LOG_MAX_LINES + 10; i += 1) reloaded.add({ at: i, source: "page", text: `line ${i}` });
  assert.equal(new MePassLog(storage).lines.length, MEPASS_LOG_MAX_LINES);
  storage.setItem(MEPASS_LOG_KEY, "{not json");
  assert.equal(new MePassLog(storage).lines.length, 0);
  reloaded.clear();
  assert.equal(storage.data.has(MEPASS_LOG_KEY), false);
  assert.equal(new MePassLog(undefined).lines.length, 0);
});

/* ---------------------------------------------------------------- host helpers */

test("host helpers: new-window links, masked query, timeout bounds, channel presence", () => {
  const anchor = (target: string | null, href: string) => ({ getAttribute: (name: string) => (name === "target" ? target : null), href });
  assert.equal(opensNewWindow(anchor("_blank", "https://explorer.mec.me/x"), "https://tab.example"), true);
  assert.equal(opensNewWindow(anchor(null, "https://explorer.mec.me/x"), "https://tab.example"), false);
  assert.equal(opensNewWindow(anchor("_self", "/home"), "https://tab.example"), false);
  assert.equal(opensNewWindow(anchor("_blank", "mailto:a@b.c"), "https://tab.example"), false);
  assert.equal(maskedQuery("?theme=light&token=abcdef&authCode=12"), "theme=light&token=<masked: 6 characters>&authCode=<masked: 2 characters>");
  assert.equal(maskedQuery(""), "(none)");
  assert.equal(timeoutSeconds(undefined), 120);
  assert.equal(timeoutSeconds("2"), 5);
  assert.equal(timeoutSeconds("9999"), 600);
  assert.equal(timeoutSeconds("abc"), 120);
  assert.deepEqual(
    channelPresence({ webkit: { messageHandlers: { jsToApp: {} } } }).filter((c) => c.present).map((c) => c.name),
    ["window.webkit.messageHandlers.jsToApp"],
  );
});

test("txFacts reads the fee payer, granter, key type and probe events of a transaction", () => {
  const facts = txFacts({
    tx_response: {
      height: "100",
      code: 0,
      gas_used: "196503",
      gas_wanted: "385142",
      raw_log: "",
      events: [{ type: "wasm", attributes: [{ key: "found", value: "true" }, { key: "tier", value: "2" }] }, { type: "message", attributes: [{ key: "x", value: "y" }] }],
    },
    tx: {
      auth_info: { fee: { amount: [{ amount: "10617", denom: "umec" }], payer: "", granter: "" }, signer_infos: [{ public_key: { "@type": "/ethermint.crypto.v1.ethsecp256k1.PubKey" } }] },
      body: { messages: [{ "@type": "/cosmwasm.wasm.v1.MsgExecuteContract", sender: ADDRESS, contract: PROBE }] },
    },
  });
  assert.deepEqual(facts, {
    code: 0,
    height: "100",
    gas: "196503 used of 385142",
    fee: "10617 umec",
    feePayer: "(empty)",
    feeGranter: "(empty)",
    signerKeyType: "/ethermint.crypto.v1.ethsecp256k1.PubKey",
    messageType: "/cosmwasm.wasm.v1.MsgExecuteContract",
    sender: ADDRESS,
    contract: PROBE,
    rawLog: "",
    contractEvents: ["wasm.found=true", "wasm.tier=2"],
  });
  assert.equal(txFacts({ code: 5 }), undefined);
});

/* ---------------------------------------------------------------- the diagnostics page */

test("readUserInfo keeps the address, field names and harmless values only", () => {
  const read = readUserInfo({ result: true, methodId: "/x", token: "secret", way: "ANDROID", langH5: "en_US", address: ADDRESS, nation: "KEN", authStatus: "ADVANCED_AUTH", level: "2" });
  assert.equal(read.address, ADDRESS);
  assert.deepEqual(read.fields, ["address", "authStatus", "langH5", "level", "methodId", "nation", "result", "token", "way"]);
  assert.deepEqual(read.safeValues?.map(([key]) => key), ["langH5", "result", "way"]);
  assert.doesNotMatch(JSON.stringify(read), /KEN|ADVANCED_AUTH|secret/);
});

const env = (inHost: boolean) => ({
  channels: [
    { name: "window.flutter_inappwebview", present: false },
    { name: "window.jsToApp", present: inHost },
  ],
  userAgent: "test agent",
  viewport: "375 x 812 CSS px",
  pixelRatio: 3,
  safeArea: "top 0px, right 0px, bottom 0px, left 0px",
  mastheadTop: "0px",
  colorScheme: "light" as const,
  themeInUse: "light" as const,
  hostFoundBy: "channel",
  savedTheme: "none",
  query: "(none)",
  path: "/mepass",
  storage: true,
  cookies: true,
  meConnectInstalled: inHost,
});

const viewProps = (patch: Partial<MePassViewProps> = {}): MePassViewProps => ({
  facts: env(true),
  appNetworkName: "ME Network Testnet",
  probes: { testnet: PROBE },
  explorers: { mainnet: "https://explorer.mec.me", testnet: "https://www.explorer-testnet.me" },
  timeoutS: 120,
  user: { status: "idle" },
  addressFacts: {},
  target: "mainnet",
  feePayerSelf: false,
  sign: { status: "idle" },
  lookups: { mainnet: { status: "idle" }, testnet: { status: "idle" } },
  hash: undefined,
  lookOn: ["mainnet", "testnet"],
  logLines: [],
  logHeader: [],
  copyStatus: undefined,
  onRefresh: noop,
  onAskUser: noop,
  onTarget: noop,
  onFeePayerSelf: noop,
  onSign: noop,
  onCopy: noop,
  onClear: noop,
  ...patch,
});

test("ME Pass check: a missing mainnet probe reads 'not deployed' and its send is held with the reason", () => {
  const page = html(<MePassView {...viewProps()} />);
  assert.match(page, /data-testid="mepass-probe-missing-mainnet">Probe not deployed\./);
  assert.match(page, /The probe is not deployed on Mainnet\./);
  assert.match(page, new RegExp(PROBE));
  assert.match(page, /Inside ME Pass/);
  assert.match(page, /Not reported by the bridge/);
});

test("ME Pass check: outside ME Pass nothing can be sent, and the page says why", () => {
  const page = html(<MePassView {...viewProps({ facts: env(false), target: "testnet" })} />);
  assert.match(page, /Not inside ME Pass/);
  assert.match(page, /Open this page inside ME Pass to send it\./);
  assert.match(page, /Open this page inside ME Pass to ask\./);
});

test("ME Pass check: a refusal, an unknown answer and a landed transaction each read plainly", () => {
  const refused = html(<MePassView {...viewProps({ target: "testnet", sign: { status: "answered", request: '{"method":"sendAuthSign"}', answerRaw: '{"authSignResult":"FAIL"}', reading: readSignAnswer({ authSignResult: "FAIL", message: "User rejected" }), seconds: "3.0" } })} />);
  assert.match(refused, /ME Pass did not sign: User rejected/);
  assert.match(refused, /Send another \(a new transaction\)/);
  const unknown = html(<MePassView {...viewProps({ target: "testnet", sign: { status: "answered", answerRaw: "{}", reading: readSignAnswer({ authSignResult: "SUCCESS", txnData: "ok" }) } })} />);
  assert.match(unknown, /cannot read a transaction hash/);
  const facts = txFacts({ tx_response: { height: "9", code: 0, gas_used: "1", gas_wanted: "2", events: [] }, tx: { auth_info: { fee: { amount: [], payer: ADDRESS, granter: "" } } } });
  assert.ok(facts !== undefined);
  const landed = html(
    <MePassView
      {...viewProps({
        target: "testnet",
        sign: { status: "answered", reading: readSignAnswer({ authSignResult: "SUCCESS", txnData: HASH }), seconds: "4.2" },
        hash: HASH,
        lookups: { mainnet: { status: "not_found", checks: 40 }, testnet: { status: "found", facts } },
      })}
    />,
  );
  assert.match(landed, /ME Pass signed and answered in 4\.2 s/);
  assert.match(landed, /Landed, code 0/);
  assert.match(landed, /Not on Mainnet after 40 looks\./);
  assert.match(landed, new RegExp(`fee.payer.*${ADDRESS}`));
});

/* ---------------------------------------------------------------- connect: one wallet connecting */

test("connect: only the wallet being connected says Connecting; the others are held with their labels", () => {
  const detected: DetectedSigner[] = [
    { kind: "mepass", available: false, reason: "Open Tab inside the ME Pass app to sign with it." },
    { kind: "mewallet", available: true, reason: undefined },
    { kind: "keplr", available: true, reason: undefined },
  ];
  const page = html(
    <ConnectView
      network="testnet"
      networkName="ME Network Testnet"
      detected={detected}
      wallet={{ status: "connecting", connecting: "keplr" }}
      style="evm"
      probeAddress={undefined}
      probeResult={undefined}
      explorerUrl="https://www.explorer-testnet.me"
      onStyle={noop}
      onConnect={noop}
      onDisconnect={noop}
      onProbe={noop}
    />,
  );
  const button = (kind: string) => new RegExp(`<button[^>]*data-testid="connect-${kind}"[^>]*>([\\s\\S]*?)</button>`).exec(page);
  const keplr = button("keplr");
  const mewallet = button("mewallet");
  assert.ok(keplr !== null && mewallet !== null);
  assert.match(keplr[0], /disabled/);
  assert.match(keplr[1] ?? "", /Connecting/);
  assert.match(mewallet[0], /disabled/);
  assert.doesNotMatch(mewallet[1] ?? "", /Connecting/);
  assert.match(mewallet[1] ?? "", /^Connect$/);
  assert.equal((page.match(/Wait: Keplr is connecting\./g) ?? []).length, 1);
});

test("connect: inside ME Pass the check is offered, and a connected ME Pass names the network caveat", () => {
  const detected: DetectedSigner[] = [{ kind: "mepass", available: true, reason: undefined }];
  const signer = mepassSigner(fakeHost().host, { timeoutMs: 50 });
  const page = html(
    <ConnectView
      network="testnet"
      networkName="ME Network Testnet"
      detected={detected}
      wallet={{ status: "connected", signer, address: ADDRESS }}
      style="evm"
      probeAddress={PROBE}
      probeResult={undefined}
      explorerUrl="https://www.explorer-testnet.me"
      onStyle={noop}
      onConnect={noop}
      onDisconnect={noop}
      onProbe={noop}
    />,
  );
  assert.match(page, /href="\/mepass"/);
  assert.match(page, /Run the ME Pass check/);
  assert.match(page, /ME Pass signs on the network its own wallet uses, which Tab cannot choose: ME Network Mainnet/);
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
function fakeRpc(answers: Record<string, { status?: number; body?: unknown; fail?: boolean }>) {
  const calls: { url: string; body: { method: string; params: { tx: string } } }[] = [];
  const fetchImpl: BroadcastFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) as { method: string; params: { tx: string } } });
    const answer = answers[url] ?? { status: 404, body: "no" };
    if (answer.fail === true) throw new Error("network down");
    return { status: answer.status ?? 200, text: async () => (typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body)) };
  };
  return { calls, fetchImpl };
}

const MAINNET_RPC = { network: "mainnet" as const, rpcUrl: "https://tab.example/api/chain/mainnet/rpc" };
const ACCEPTED: BroadcastResult = { network: "mainnet", accepted: true, code: 0, log: "", hash: FIELD.hash };

test("broadcast: sends the exact bytes once per hash; code 0 and an already-known transaction count as accepted, silence as unknown", async () => {
  const rpc = fakeRpc({ [MAINNET_RPC.rpcUrl]: { body: { jsonrpc: "2.0", id: 1, result: { code: 0, log: "", hash: FIELD.hash } } } });
  const sent = new Map<string, Promise<BroadcastResult>>();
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

/** A signer for the field fixture's address, over a fake container, with a recording broadcaster. */
function fieldSigner(result: BroadcastResult = ACCEPTED) {
  const fake = fakeHost(undefined, { address: FIELD.sender });
  const sent: { hash: string; bytes: Uint8Array }[] = [];
  const bridge = new MePassBridge(fake.host, channelOf(fake.host), { timeoutMs: 1_000 });
  const lines = traced(bridge);
  const signer = mepassSigner(fake.host, {
    bridge,
    broadcast: async (hash, bytes) => {
      sent.push({ hash, bytes });
      return result;
    },
  });
  return { fake, sent, signer, lines };
}

test("ME Pass signer: the real three-message answer is checked, sent once, and its hash handed to the tracker", async () => {
  const { fake, sent, signer, lines } = fieldSigner();
  const hashes: string[] = [];
  const signing = signer.execute(FIELD.contract, { whoami: {} }, [], { onHash: (hash) => hashes.push(hash) });
  for (let tries = 0; tries < 100 && !fake.sent.some((request) => request.method === "sendAuthSign"); tries += 1) await new Promise((done) => setTimeout(done, 1));
  for (const message of FIELD_ANSWERS) fake.meConnect(message);
  assert.deepEqual(await signing, { txHash: FIELD.hash });
  assert.deepEqual(hashes, [FIELD.hash]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.hash, FIELD.hash);
  assert.equal(Buffer.from(sent[0]?.bytes ?? []).toString("base64"), FIELD.txRaw);
  // The call asked for exactly what was checked.
  const call = fake.sent.find((request) => request.method === "sendAuthSign");
  assert.deepEqual([call?.params["contract"], call?.params["msg"], call?.params["funds"]], [FIELD.contract, { whoami: {} }, []]);
  // The answer settles the call once; the two repeats are logged and ignored.
  const kinds = lines.filter((line) => line.method === "sendAuthSign").map((line) => line.kind);
  assert.deepEqual(kinds, ["sent", "answer", "duplicate", "duplicate"]);
  assert.match(lines.find((line) => line.kind === "answer" && line.method === "sendAuthSign")?.note ?? "", /no methodId in the answer; matched by method/);
  assert.match(lines.filter((line) => line.kind === "duplicate")[1]?.note ?? "", /the same answer again \(sent as sendAuthSignEncryption\)/);
});

test("ME Pass signer: after a timeout, signing again works even when ME Pass signs the very same bytes, and they are sent once", async () => {
  const fake = fakeHost(undefined, { address: FIELD.sender });
  const bridge = new MePassBridge(fake.host, channelOf(fake.host), { timeoutMs: 30 });
  const lines = traced(bridge);
  const sent: string[] = [];
  const signer = mepassSigner(fake.host, { bridge, broadcast: async (hash) => (sent.push(hash), ACCEPTED) });
  await assert.rejects(signer.execute(FIELD.contract, { whoami: {} }, []), (error: SignerError) => error.code === "timeout");
  // The person approves after the timeout: logged as late, never sent.
  for (const message of FIELD_ANSWERS) fake.meConnect(message);
  assert.equal(sent.length, 0);
  await new Promise((done) => setTimeout(done, 5));
  // Nothing was sent, so the sequence did not move and ME Pass may sign the same bytes again: the new call takes them.
  const again = signer.execute(FIELD.contract, { whoami: {} }, []);
  for (let tries = 0; tries < 100 && fake.sent.filter((request) => request.method === "sendAuthSign").length < 2; tries += 1) await new Promise((done) => setTimeout(done, 1));
  for (const message of FIELD_ANSWERS) fake.meConnect(message);
  assert.deepEqual(await again, { txHash: FIELD.hash });
  assert.deepEqual(sent, [FIELD.hash]);
  assert.deepEqual(
    lines.filter((line) => line.method === "sendAuthSign").map((line) => line.kind),
    ["sent", "timeout", "late_answer", "duplicate", "duplicate", "sent", "answer", "duplicate", "duplicate"],
  );
});

test("broadcast: a definite refusal sent nothing, so the same bytes may be sent again; an accepted or unanswered send never is", async () => {
  const sent = new Map<string, Promise<BroadcastResult>>();
  const refusing = fakeRpc({ [MAINNET_RPC.rpcUrl]: { status: 429, body: { error: { message: "too many broadcasts" } } } });
  assert.equal((await broadcastOnce(FIELD.hash, TXRAW, MAINNET_RPC, refusing.fetchImpl, sent).result).accepted, false);
  await new Promise((done) => setTimeout(done, 0));
  const accepting = fakeRpc({ [MAINNET_RPC.rpcUrl]: { body: { result: { code: 0, log: "" } } } });
  const retry = broadcastOnce(FIELD.hash, TXRAW, MAINNET_RPC, accepting.fetchImpl, sent);
  assert.equal(retry.repeat, false);
  assert.equal((await retry.result).accepted, true);
  await new Promise((done) => setTimeout(done, 0));
  assert.equal(broadcastOnce(FIELD.hash, TXRAW, MAINNET_RPC, accepting.fetchImpl, sent).repeat, true);
  assert.equal(accepting.calls.length, 1);
  const silent = new Map<string, Promise<BroadcastResult>>();
  await broadcastOnce(FIELD.hash, TXRAW, MAINNET_RPC, fakeRpc({ [MAINNET_RPC.rpcUrl]: { fail: true } }).fetchImpl, silent).result;
  await new Promise((done) => setTimeout(done, 0));
  assert.equal(broadcastOnce(FIELD.hash, TXRAW, MAINNET_RPC, accepting.fetchImpl, silent).repeat, true);
});

test("ME Pass signer: a signed transaction that is not the call asked for is refused and never sent", async () => {
  for (const [contract, msg, funds, words] of [
    [PROBE, { whoami: {} }, [], /the contract is me1tqww.*, not me1yg60/],
    [FIELD.contract, { whoami: { as: "someone" } }, [], /the message is \{"whoami":\{\}\}, not \{"whoami":\{"as":"someone"\}\}/],
    [FIELD.contract, { whoami: {} }, [{ denom: "umec", amount: "5" }], /the funds are none, not 5 umec/],
  ] as const) {
    const { fake, sent, signer } = fieldSigner();
    const signing = signer.execute(contract, msg, [...funds]);
    await fake.answerNext("sendAuthSign", { authSignResult: "SUCCESS", txnData: FIELD.txnData });
    await assert.rejects(signing, (error: SignerError) => {
      assert.equal(error.code, "not_what_was_asked");
      assert.match(error.message, /^ME Pass signed something other than the call Tab asked for, so Tab did not send it: /);
      assert.match(error.message, words);
      assert.match(error.hint, /Nothing was sent/);
      assert.equal(error.txHash, undefined);
      return true;
    });
    assert.equal(sent.length, 0);
  }
  // Signed by someone other than the address ME Pass shares.
  const fake = fakeHost(undefined, { address: ADDRESS });
  const sent: unknown[] = [];
  const signer = mepassSigner(fake.host, { timeoutMs: 1_000, broadcast: async (hash) => (sent.push(hash), ACCEPTED) });
  const signing = signer.execute(FIELD.contract, { whoami: {} }, []);
  await fake.answerNext("sendAuthSign", { authSignResult: "SUCCESS", txnData: FIELD.txnData });
  await assert.rejects(signing, (error: SignerError) => error.code === "not_what_was_asked" && /the sender is me1gvtx.*signing key belongs to me1gvtx/.test(error.message));
  assert.equal(sent.length, 0);
});

test("ME Pass signer: a node that refuses the checked transaction is worded as nothing sent; silence is followed by hash", async () => {
  const refusing = fieldSigner({ network: "mainnet", accepted: false, code: 32, log: "account sequence mismatch, expected 3, got 2", hash: undefined });
  const hashes: string[] = [];
  const refused = refusing.signer.execute(FIELD.contract, { whoami: {} }, [], { onHash: (hash) => hashes.push(hash) });
  await refusing.fake.answerNext("sendAuthSign", { authSignResult: "SUCCESS", txnData: FIELD.txnData });
  await assert.rejects(refused, (error: SignerError) => {
    assert.equal(error.code, "refused_by_chain");
    assert.equal(error.message, "ME Network refused the signed transaction before it entered a block: account sequence mismatch, expected 3, got 2 (code 32)");
    assert.match(error.hint, /Another transaction from this address was still waiting\. Nothing was sent and no fee was spent/);
    assert.equal(error.txHash, undefined);
    return true;
  });
  assert.equal(hashes.length, 0);

  const silent = fieldSigner({ network: "mainnet", accepted: false, unanswered: true, code: undefined, log: "the node did not answer: network down", hash: undefined });
  const followed = silent.signer.execute(FIELD.contract, { whoami: {} }, [], { onHash: (hash) => hashes.push(hash) });
  await silent.fake.answerNext("sendAuthSign", { authSignResult: "SUCCESS", txnData: FIELD.txnData });
  assert.deepEqual(await followed, { txHash: FIELD.hash });
  assert.deepEqual(hashes, [FIELD.hash]);
  assert.equal(silent.sent.length, 1);

  // A plain hash means ME Pass sent it: it is never sent again.
  const plain = fieldSigner();
  const hashed = plain.signer.execute(FIELD.contract, { whoami: {} }, []);
  await plain.fake.answerNext("sendAuthSign", { authSignResult: "SUCCESS", txnData: HASH });
  assert.deepEqual(await hashed, { txHash: HASH });
  assert.equal(plain.sent.length, 0);

  // A cancel: nothing signed, nothing sent.
  const cancelled = fieldSigner();
  const declined = cancelled.signer.execute(FIELD.contract, { whoami: {} }, []);
  await cancelled.fake.answerNext("sendAuthSign", { authSignResult: "CANCEL" });
  await assert.rejects(declined, (error: SignerError) => error.code === "rejected" && /Nothing was sent/.test(error.hint));
  assert.equal(cancelled.sent.length, 0);
});

test("bridge: a signed answer that arrives after the timeout is logged as late, its repeats as repeats, and nothing settles", async () => {
  const fake = fakeHost();
  const bridge = new MePassBridge(fake.host, channelOf(fake.host), { timeoutMs: 20 });
  const lines = traced(bridge);
  await assert.rejects(bridge.call("sendAuthSign", { type: "MsgExecuteContract" }), (error: SignerError) => error.code === "timeout");
  for (const message of FIELD_ANSWERS) fake.meConnect(message);
  assert.deepEqual(lines.map((line) => line.kind), ["sent", "timeout", "late_answer", "duplicate", "duplicate"]);
  assert.match(lines[2]?.note ?? "", /Tab neither reads nor sends it/);
});

test("readBridgeMessage keeps fields beside params, so a hash there is read", () => {
  const read = readBridgeMessage({ method: "sendAuthSign", txHash: HASH, params: { methodId: "/x", authSignResult: "SUCCESS" } });
  assert.ok(read !== undefined);
  assert.equal(read.answer["txHash"], HASH);
  assert.equal(readSignAnswer(read.answer).outcome, "sent");
  // params wins over a field of the same name outside it.
  assert.equal(readBridgeMessage({ method: "m", result: false, params: { result: true } })?.answer["result"], true);
});
