/**
 * What Tab adds around ME Pass (the bridge and signing are `@trytabai/me`'s,
 * with tests of their own): the persisted log, the diagnostics page's pure
 * pieces and views, and the connect screen's per-wallet state.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import { MeError, WALLETS, type DetectedWallet, type MeWallet } from "@trytabai/me";
import { readSignAnswer } from "@trytabai/me/mepass";

import { ConnectView } from "../components/app/screens/connect";
import { MePassView, readUserInfo, type MePassViewProps } from "../components/app/screens/mepass";
import { maskedQuery, opensNewWindow, timeoutSeconds, txFacts } from "../src/signer/mepass-host";
import { lineFromTrace, logText, MEPASS_LOG_KEY, MEPASS_LOG_MAX_LINES, MePassLog, type LogStorage } from "../src/signer/mepass-log";

const ADDRESS = "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq";
const PROBE = "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z";
const HASH = "DFFE0BCA48DA1727BF366654EBF82CF1B0DBC8986D0CD556BA3A714D3C748450";
const html = (node: React.ReactElement) => renderToStaticMarkup(node).replace(/<!-- -->/g, "");
const noop = () => undefined;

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

test("host helpers: new-window links, masked query, timeout bounds", () => {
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
  const detected: DetectedWallet[] = [
    { kind: "mepass", name: "ME Pass", available: false, reason: "Open Tab inside the ME Pass app to sign with it." },
    { kind: "mewallet", name: "Meta Earth Wallet extension", available: true, reason: undefined },
    { kind: "keplr", name: "Keplr", available: true, reason: undefined },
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
  const detected: DetectedWallet[] = [{ kind: "mepass", name: "ME Pass", available: true, reason: undefined }];
  const signer: MeWallet = {
    kind: "mepass",
    name: "ME Pass",
    address: ADDRESS,
    network: "mainnet",
    keyStyle: undefined,
    supports: WALLETS.mepass,
    submit: async () => assert.fail("nothing is signed here"),
    execute: async () => assert.fail("nothing is signed here"),
  };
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
