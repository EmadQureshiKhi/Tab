/**
 * A fake ME Pass container for the browser tests, installed before the page
 * loads under a real channel name, so the app runs its ordinary detection,
 * bridge and signer code. It answers through `window.MeConnect` the way the
 * JSBridge guide describes, and records every string it is sent in
 * `window.__mepassSent`.
 *
 * Nothing here signs. The "ok" answers name a fixed hash, which the fake
 * chain in `world.ts` reports as landed on testnet. The "signed" answers are
 * ME Pass 4.6.9's real answer from an iPhone (a signed whoami on the
 * Mainnet probe, already public on chain as ED445DDD...260A), sent three
 * times as ME Pass sends it.
 */

import { readFileSync } from "node:fs";

import { expect, test, type Page } from "@playwright/test";

import { DEPLOYMENTS } from "../src/config/deployments";
import { NETWORK_COOKIE, type ChainNetwork } from "../src/dashboard/network";
import { cw2Answer, OWNER, WORLD_VERSIONS } from "./world";

export const FAKE_HASH = "AB".repeat(32);
/** The fake chain's level-2 owner, so the app's identity reads find an ME ID. */
export const FAKE_ADDRESS = OWNER;
export const FAKE_TOKEN = "FAKE-SESSION-TOKEN-not-real-0123456789";

export type BridgeMode =
  /** `window.jsToApp`; answers in 0.3 s. */
  | "ok"
  /** `window.flutter_inappwebview`, injected 0.6 s after load with Flutter's ready event. */
  | "flutter"
  /** Signing answered `authSignResult: "FAIL"`. */
  | "fail"
  /** Signing answered `result: false` with the guide's host error. */
  | "error"
  /** Never answers anything. */
  | "silent"
  /** Answers signing 6 s late. */
  | "late"
  /** Signing answered SUCCESS with a `txnData` that holds no hash. */
  | "weird"
  /** Answers without a `methodId`. */
  | "nomethodid"
  /** ME Pass's real answer: getUserInfo shares the field signer, and signing answers SUCCESS with the signed transaction, three times, methodId empty. */
  | "signed"
  /** The same signed transaction, but getUserInfo shares another address, so it is not the call Tab asked for. */
  | "signed_other"
  /** As "signed", with the signed transaction as TxRaw bytes in a `tx_bytes` field. */
  | "bytes"
  /** Refuses `closeMiniApp`. */
  | "noclose";

/** ME Pass's real answer to one sendAuthSign: the signer, the probe, txnData, and the TxRaw and hash it lands as. */
export const FIELD = JSON.parse(readFileSync(new URL("../../../packages/chain/test/fixtures/mepass-signed.json", import.meta.url), "utf8")) as {
  readonly hash: string;
  readonly sender: string;
  readonly contract: string;
  readonly txnData: string;
  readonly txRaw: string;
};

/** The init script, as a string: a function would be serialised with the test runner's helpers. */
function script(mode: BridgeMode): string {
  return `(() => {
  const mode = ${JSON.stringify(mode)};
  const sent = [];
  window.__mepassSent = sent;
  function reply(payloadText) {
    let request;
    try { request = JSON.parse(payloadText); } catch { return; }
    const method = request.method;
    const params = request.params || {};
    const field = mode === "signed" || mode === "signed_other" || mode === "bytes";
    const methodId = mode === "nomethodid" ? undefined : field ? "" : params.methodId;
    if (mode === "silent") return;
    const delay = mode === "late" && method === "sendAuthSign" ? 6000 : 300;
    setTimeout(() => {
      if (typeof window.MeConnect !== "function") return;
      if (method === "getUserInfo") {
        window.MeConnect({ method, params: { result: true, methodId, token: ${JSON.stringify(FAKE_TOKEN)}, way: "IOS", langH5: "en_US",
          address: mode === "signed" || mode === "bytes" ? ${JSON.stringify(FIELD.sender)} : ${JSON.stringify(FAKE_ADDRESS)}, nation: "KEN", authNation: "KEN", authStatus: "ADVANCED_AUTH", inviteCode: "INVITE42", level: "2" } });
      } else if (method === "sendAuthSign") {
        const answer = mode === "fail" ? { result: true, methodId, authSignResult: "FAIL", message: "User rejected the request" }
          : mode === "error" ? { result: false, methodId, code: "APP_BRIDGE_ERROR", message: "App Bridge call failed." }
          : mode === "weird" ? { result: true, methodId, authSignResult: "SUCCESS", txnData: { status: "submitted" } }
          : mode === "bytes" ? { methodId, authSignResult: "SUCCESS", txnData: JSON.stringify({ tx_bytes: ${JSON.stringify(FIELD.txRaw)} }) }
          : field ? { methodId, authSignResult: "SUCCESS", txnData: ${JSON.stringify(FIELD.txnData)} }
          : { result: true, methodId, authSignResult: "SUCCESS", txnData: ${JSON.stringify(FAKE_HASH)} };
        // After an approval ME Pass sends its answer three times, under three names.
        for (const name of field ? ["sendAuthSign", "authSign", "sendAuthSignEncryption"] : [method]) window.MeConnect(JSON.stringify({ method: name, params: answer }));
      } else if (method === "openLink") {
        window.MeConnect({ method, params: { result: true, methodId } });
      } else if (method === "closeMiniApp") {
        window.MeConnect({ method, params: mode === "noclose" ? { result: false, methodId, code: "APP_BRIDGE_ERROR", message: "close refused" } : { result: true, methodId } });
      } else {
        window.MeConnect({ method, params: { result: false, methodId, code: "APP_BRIDGE_ERROR", message: "not simulated" } });
      }
    }, delay);
  }
  const channel = { postMessage(payload) { sent.push(payload); reply(payload); } };
  if (mode === "flutter") {
    setTimeout(() => {
      window.flutter_inappwebview = { callHandler(name, payload) { if (name !== "jsToApp") return Promise.reject(new Error("unknown handler " + name)); sent.push(payload); reply(payload); return Promise.resolve(true); } };
      window.dispatchEvent(new Event("flutterInAppWebViewPlatformReady"));
    }, 600);
  } else {
    window.jsToApp = channel;
  }
})();`;
}

/** Installs the fake container on `page` before any of its scripts run. */
export async function installMePass(page: Page, mode: BridgeMode = "ok"): Promise<void> {
  await page.addInitScript(script(mode));
}

/** The network a test chose for its page with {@link chooseNetwork}; none means ME Pass's own default. */
const CHOSEN = new WeakMap<Page, ChainNetwork>();

/**
 * The person's own choice of network, as the masthead switch records it: the
 * `tab-network` cookie, set before the first page loads. Inside ME Pass with no
 * choice, Tab opens on Mainnet (ME Pass signs only there, and Tab is live there).
 */
export async function chooseNetwork(page: Page, network: ChainNetwork): Promise<void> {
  const baseURL = test.info().project.use.baseURL;
  if (baseURL === undefined) throw new Error("the e2e config names no baseURL");
  await page.context().addCookies([{ name: NETWORK_COOKIE, value: network, url: baseURL }]);
  CHOSEN.set(page, network);
}

/**
 * Opens `path` and waits until the page shows the network it should: the one
 * chosen with {@link chooseNetwork}, else Mainnet, ME Pass's default. The first
 * page of a session inside ME Pass renders on Testnet until the app finds ME
 * Pass, then renders again on Mainnet; waiting for the footer's marker means
 * nothing is measured on the page that is about to be replaced.
 */
export async function openInMePass(page: Page, path: string): Promise<void> {
  await page.goto(path, { waitUntil: "domcontentloaded" });
  await expect(page.locator("footer").getByTestId("footer-network-marker")).toHaveText(CHOSEN.get(page) === "testnet" ? "Testnet" : "Mainnet");
}

/** Every request the page posted to the fake container, parsed. */
export async function mepassRequests(page: Page): Promise<{ method: string; params: Record<string, unknown> }[]> {
  const raw = await page.evaluate(() => (window as unknown as { __mepassSent?: string[] }).__mepassSent ?? []);
  return raw.map((text) => JSON.parse(text) as { method: string; params: Record<string, unknown> });
}

/**
 * Mainnet's Tab contracts as a fresh launch answers them: the contracts from the
 * deploy records, with no owner registered, no service listed and no round yet.
 * A refusal has the node's shape and the contract's own words, so the app reads
 * it as "no such record". A query the world does not know is refused with words
 * no screen treats as an answer, so a new read shows up as a read error in a
 * test rather than passing unnoticed.
 */
function mainnetContractAnswer(contract: string, msg: Record<string, Record<string, unknown>>, versions: "v1" | "v2"): unknown {
  const [name, args] = Object.entries(msg)[0] ?? ["", {}];
  const deployed = DEPLOYMENTS.mainnet;
  if (contract === deployed["tab-book"]) {
    if (name === "owner_by_address") return { error: `Generic error: ${String(args["address"])} is not a registered owner` };
    if (name === "owner") return { error: `Generic error: no owner is registered for DID ${String(args["did"])}` };
    // tab-book 0.5.0 has no cover pool and refuses the query; 0.6.0 answers an empty one on launch day.
    if (name === "cover_pool") return versions === "v2" ? { denom: args["denom"], amount: "0" } : { error: "Error parsing into type tab_book::msg::QueryMsg: unknown variant `cover_pool`" };
    // Mainnet's terms (deploy/lib/params.mjs MAINNET), with 0.6.0's cover share where the book is 0.6.0.
    if (name === "config") {
      return {
        protocol_fee_bps: 50,
        credit: [
          { denom: "umec", tier_two: { baseline: "5000000", ceiling: "100000000" }, min_bond: "25000000" },
          { denom: "uusdt", tier_two: { baseline: "500000", ceiling: "10000000" }, min_bond: "2500000" },
        ],
        ...(versions === "v2" ? { cover_share_bps: 5000, lost_dispute_cooldown_secs: 2_592_000 } : {}),
      };
    }
  }
  if (contract === deployed["tab-registry"] && name === "services") return { services: [] };
  if (contract === deployed["tab-rounds"] && name === "rounds") return { rounds: [] };
  return { error: `the e2e world does not answer ${name} on ${contract}` };
}

/**
 * Answers the app's mainnet proxy: the fake owner has no ME ID there, Tab's
 * contracts answer as on launch day (see {@link mainnetContractAnswer}), and
 * every transaction the page asks about has landed (a whoami on the probe, fee
 * paid by the signer, no granter), unless `landed` is false. Broadcasts through
 * the RPC proxy are accepted and recorded in the returned list.
 */
export async function fakeMainnet(
  page: Page,
  options: {
    readonly landed?: boolean;
    /** A real case: these addresses hold a level-2 ME ID on Mainnet (and none on Testnet). */
    readonly meIds?: readonly string[];
    /** Holds each transaction lookup this long, as a slow network would. */
    readonly lookupDelayMs?: number;
    /** The versions Tab's mainnet contracts report: version 1 (the default, the code mainnet runs until its upgrade) or 2. */
    readonly versions?: "v1" | "v2";
  } = {},
): Promise<{ broadcasts: string[] }> {
  const broadcasts: string[] = [];
  let height = 16_600_000;
  await page.route("**/api/chain/mainnet/rest/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const json = (status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (path.endsWith("/metaearth/did/did")) {
      const address = url.searchParams.get("address") ?? "";
      if (options.meIds?.includes(address) === true) {
        return json(200, { info: { did: "2612129581100", address, pubkey: "", status: "DID_STATUS_ACTIVE", regionId: "ken", kycLevel: "KYC_LEVEL_TWO", sub_account: "" } });
      }
      return json(500, { code: 2, message: "codespace did code 111: did not found" });
    }
    // A contract's cw2 record, by which the app tells its version.
    const raw = /\/cosmwasm\/wasm\/v1\/contract\/([^/]+)\/raw\/(.+)$/.exec(path);
    if (raw !== null) {
      const name = Object.entries(DEPLOYMENTS.mainnet).find(([, address]) => address === raw[1])?.[0];
      const kind = name === "probe" ? "tab-probe" : name;
      if (kind === undefined || !(kind in WORLD_VERSIONS.v1)) return json(500, { code: 5, message: "no such contract", details: [] });
      return json(200, cw2Answer(kind, WORLD_VERSIONS[options.versions ?? "v1"][kind as keyof typeof WORLD_VERSIONS.v1]));
    }
    const smart = /\/cosmwasm\/wasm\/v1\/contract\/([^/]+)\/smart\/(.+)$/.exec(path);
    if (smart !== null) {
      const query = JSON.parse(Buffer.from(decodeURIComponent(smart[2] ?? "").replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")) as Record<string, Record<string, unknown>>;
      const answer = mainnetContractAnswer(smart[1] ?? "", query, options.versions ?? "v1");
      const refused = (answer as { error?: string }).error;
      if (refused !== undefined) return json(500, { code: 2, message: `codespace wasm code 9: query wasm contract failed: ${refused}`, details: [] });
      return json(200, { data: answer });
    }
    if (options.lookupDelayMs !== undefined && path.includes("/cosmos/tx/v1beta1/txs")) await new Promise((resolve) => setTimeout(resolve, options.lookupDelayMs));
    if (path.endsWith("/blocks/latest")) {
      height += 1;
      return json(200, { sdk_block: { header: { height: String(height), time: new Date().toISOString() } } });
    }
    const landed = options.landed !== false;
    if (landed && path.endsWith("/cosmos/tx/v1beta1/txs")) return json(200, { total: "1", tx_responses: [{}] });
    const tx = /\/cosmos\/tx\/v1beta1\/txs\/([0-9A-F]{64})$/.exec(path);
    if (landed && tx !== null) {
      return json(200, {
        tx_response: { txhash: tx[1], height: String(height), code: 0, gas_used: "196503", gas_wanted: "385142", raw_log: "", events: [{ type: "wasm", attributes: [{ key: "action", value: "whoami" }, { key: "found", value: "false" }] }] },
        tx: {
          auth_info: { fee: { amount: [{ amount: "10617", denom: "umec" }], payer: "", granter: "" }, signer_infos: [{ public_key: { "@type": "/ethermint.crypto.v1.ethsecp256k1.PubKey" } }] },
          body: { messages: [{ "@type": "/cosmwasm.wasm.v1.MsgExecuteContract", sender: FAKE_ADDRESS, contract: "probe" }] },
        },
      });
    }
    return json(404, { code: 5, message: "not found" });
  });
  await page.route("**/api/chain/mainnet/rpc", (route) => {
    const body = JSON.parse(route.request().postData() ?? "{}") as { method?: string; params?: { tx?: string } };
    if (body.method !== "broadcast_tx_sync") return route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ error: { message: "not forwarded" } }) });
    broadcasts.push(body.params?.tx ?? "");
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { code: 0, log: "", hash: "" } }) });
  });
  return { broadcasts };
}

/**
 * ME Pass's own capsule, drawn over the page the way the host draws it: a
 * "..." menu and a close button, dark glyphs on a pale pill, in the row below
 * the status bar at the top right. Measured on an iPhone 12 Pro
 * (ME Pass 4.6.9): status bar 47 px, home indicator 34 px. The pill
 * measures 68 x 28 px, 15 px from the edge,
 * centred in a 44 px row: inside the 91 px Tab keeps clear, 8 px from Tab's pill.
 */
export const CAPSULE = { width: 68, height: 28, right: 15 };

export function capsuleScript(top: number): string {
  return `(() => {
  const draw = () => {
    if (document.getElementById("fake-host-chrome")) return;
    const chrome = document.createElement("div");
    chrome.id = "fake-host-chrome";
    chrome.innerHTML = '<div style="position:fixed;left:0;right:0;top:0;height:${top}px;z-index:2147483647;pointer-events:none;display:flex;align-items:flex-end;justify-content:space-between;padding:0 28px 6px;font:600 15px -apple-system,system-ui,sans-serif;color:#888"><span>9:41</span><span>100%</span></div>'
      + '<div id="fake-capsule" style="position:fixed;top:${top + (44 - CAPSULE.height) / 2}px;right:${CAPSULE.right}px;width:${CAPSULE.width}px;height:${CAPSULE.height}px;z-index:2147483647;box-sizing:border-box;border-radius:16px;border:1px solid rgba(0,0,0,0.12);background:rgba(255,255,255,0.6);display:flex;align-items:center;justify-content:space-around;font:700 16px system-ui,sans-serif;color:#000"><span>&middot;&middot;&middot;</span><span style="width:1px;height:18px;background:rgba(0,0,0,0.2)"></span><span>&times;</span></div>';
    document.body.appendChild(chrome);
  };
  if (document.body) draw(); else document.addEventListener("DOMContentLoaded", draw);
})();`;
}
