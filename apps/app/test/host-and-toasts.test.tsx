/**
 * Tab inside ME Pass before the first paint, ME Pass's network, and toasts.
 *
 * - The real boot script, run against stub windows: each way of finding ME
 *   Pass (a channel, the query it opens Tab with, the session cookie of an
 *   earlier page, a user agent naming it), none at all (dark, whatever the
 *   phone's mode), the person's saved choice, the `?theme=` query, and storage
 *   that throws.
 * - The network a page is for: the person's choice, then ME Pass's Mainnet
 *   default once Tab is live there, then the deployment's default.
 * - The ME Pass on Testnet views: the gate, the identity panel, the banner,
 *   and Mainnet before launch.
 * - Toasts: the list rules, the durations, the words for transactions and
 *   wallets, and the card itself.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { renderToStaticMarkup } from "react-dom/server";

import { THEME_BOOT_SCRIPT } from "../components/providers/theme-context";
import { GateView, gateOf } from "../components/app/owner-gate";
import { IdentityView } from "../components/app/screens/identity";
import { MePassNetworkBannerView, mepassTestnetWords } from "../components/app/mepass-network";
import { NotDeployed } from "../components/app/kit";
import { ToastCard } from "../components/app/toaster";
import { NetworkSwitchView } from "../components/shell/network-switch";
import { hostDefaultNetwork, resolveChainId } from "../src/dashboard/network";
import { resolveContracts, tabLive } from "../src/config/contracts";
import { HOST_COOKIE, hostCookieAssignment, hostOnRequest, parseHostCookie } from "../src/host";
import { addToast, mayShowAgain, MAX_TOASTS, removeToast, toastDuration, type Toast } from "../src/toast/store";
import { plainReason, signerErrorToast, txLink, txToast } from "../src/toast/words";

const html = (node: React.ReactElement) => renderToStaticMarkup(node).replace(/<!-- -->/g, "");
const noop = () => undefined;
const ADDR = "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq";

/* ---------------------------------------------------------------- the boot script */

interface Boot {
  readonly host: string | null;
  readonly found: string | null;
  readonly theme: string | null;
  readonly dark: boolean;
  readonly js: boolean;
  readonly cookie: string;
}

/** Runs the real boot script in a stub window and reports what it set on `<html>`. */
function boot(options: {
  readonly channel?: boolean;
  readonly search?: string;
  readonly cookie?: string;
  readonly userAgent?: string;
  readonly saved?: string | null;
  readonly systemDark?: boolean;
  /** A browser that cannot be asked what its system prefers. */
  readonly noMatchMedia?: boolean;
  readonly storageThrows?: boolean;
}): Boot {
  const attributes = new Map<string, string>();
  const classes = new Set<string>();
  const cookies: string[] = options.cookie === undefined ? [] : [options.cookie];
  const storage = (values: Map<string, string>) => ({
    getItem: (key: string) => {
      if (options.storageThrows === true) throw new Error("storage is off");
      return values.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      if (options.storageThrows === true) throw new Error("storage is off");
      values.set(key, value);
    },
  });
  const local = new Map<string, string>();
  if (options.saved !== undefined && options.saved !== null) local.set("tab-theme", options.saved);
  const documentElement = {
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    classList: {
      toggle: (name: string, on: boolean) => (on ? classes.add(name) : classes.delete(name)),
      add: (name: string) => classes.add(name),
    },
  };
  const document = {
    documentElement,
    get cookie() {
      return cookies.join("; ");
    },
    set cookie(value: string) {
      cookies.push(value.split(";")[0] ?? "");
    },
  };
  const window: Record<string, unknown> = {
    ...(options.noMatchMedia === true ? {} : { matchMedia: (query: string) => ({ matches: query === "(prefers-color-scheme: dark)" && options.systemDark === true }) }),
  };
  if (options.channel === true) window["webkit"] = { messageHandlers: { jsToApp: { postMessage: noop } } };
  const context = {
    window,
    document,
    location: { search: options.search ?? "" },
    navigator: { userAgent: options.userAgent ?? "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148" },
    localStorage: storage(local),
    sessionStorage: storage(new Map()),
  };
  window["localStorage"] = context.localStorage;
  runInNewContext(THEME_BOOT_SCRIPT, { ...context, ...window });
  return {
    host: attributes.get("data-host") ?? null,
    found: attributes.get("data-host-found") ?? null,
    theme: attributes.get("data-tab-theme") ?? null,
    dark: classes.has("dark"),
    js: classes.has("js"),
    cookie: cookies.join("; "),
  };
}

test("boot: every way of finding ME Pass paints light on a dark phone and keeps the host for the session", () => {
  const ways: readonly [string, Parameters<typeof boot>[0]][] = [
    ["channel", { channel: true }],
    ["query", { search: "?isPreApp=true&env=REVIEWING&version=1.0.0" }],
    ["query", { search: "?env=REVIEWING" }],
    ["query", { search: "?isPreApp" }],
    ["session", { cookie: "tab-network=testnet; tab-host=mepass" }],
    ["user agent", { userAgent: "Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Mobile/15E148 MEPass/4.6.9" }],
    ["user agent", { userAgent: "Mozilla/5.0 (Linux; Android 14; wv) ME Pass 4.6.9" }],
  ];
  for (const [how, options] of ways) {
    const result = boot({ ...options, systemDark: true });
    assert.equal(result.host, "mepass", how);
    assert.equal(result.found, how, JSON.stringify(options));
    assert.equal(result.theme, "light", how);
    assert.equal(result.dark, false, how);
    assert.equal(result.js, true, how);
    assert.match(result.cookie, /tab-host=mepass/, how);
  }
});

test("boot: outside ME Pass a first visit opens in the system's theme, and nothing marks the host", () => {
  for (const systemDark of [true, false]) {
    for (const search of ["", "?version=2", "?env=production", "?theme=", "?isPreAppX=1"]) {
      const result = boot({ search, systemDark });
      assert.equal(result.host, null, search);
      assert.equal(result.theme, systemDark ? "dark" : "light", `${search} on a ${systemDark ? "dark" : "light"} system`);
      assert.equal(result.dark, systemDark, search);
      assert.equal(result.js, true, search);
      assert.doesNotMatch(result.cookie, /tab-host/, search);
    }
  }
  for (const userAgent of ["Mozilla/5.0 (iPhone) Mobile/15E148 Telegram", "Mozilla/5.0 Chrome/141 Safari/537.36 timepassword"]) {
    assert.equal(boot({ userAgent, systemDark: true }).host, null, userAgent);
  }
});

test("boot: a system that cannot be asked gets light, the theme the stylesheets fall back to", () => {
  const result = boot({ noMatchMedia: true });
  assert.deepEqual([result.theme, result.dark, result.js], ["light", false, true]);
  assert.equal(boot({ noMatchMedia: true, saved: "dark" }).theme, "dark");
});

test("boot: outside ME Pass a saved choice and the ?theme= query win over the system", () => {
  for (const systemDark of [true, false]) {
    assert.equal(boot({ saved: "light", systemDark }).theme, "light", "a saved light choice stays light");
    assert.equal(boot({ saved: "light", systemDark }).dark, false);
    assert.equal(boot({ saved: "dark", systemDark }).theme, "dark");
    assert.equal(boot({ search: "?theme=light", systemDark }).theme, "light", "?theme=light gives light");
    assert.equal(boot({ search: "?theme=light", systemDark }).dark, false);
    assert.equal(boot({ search: "?a=1&theme=light", systemDark }).theme, "light");
    assert.equal(boot({ search: "?theme=dark", systemDark }).theme, "dark");
    // The reader's own stored choice beats the query the page was opened with.
    assert.equal(boot({ search: "?theme=light", saved: "dark", systemDark }).theme, "dark");
  }
});

test("boot: ME Pass keeps its light default on a light phone and a dark one", () => {
  for (const systemDark of [true, false]) {
    for (const options of [{ channel: true }, { search: "?isPreApp=1" }, { cookie: "tab-host=mepass" }, { userAgent: "Mozilla/5.0 (iPhone) MEPass/4.6.9" }]) {
      const result = boot({ ...options, systemDark });
      assert.equal(result.host, "mepass", JSON.stringify(options));
      assert.equal(result.theme, "light", JSON.stringify(options));
      assert.equal(result.dark, false, JSON.stringify(options));
    }
  }
});

test("boot: the person's own choice wins inside ME Pass, and storage that throws still sets the theme", () => {
  assert.equal(boot({ channel: true, saved: "dark" }).theme, "dark");
  assert.equal(boot({ channel: true, saved: "dark" }).dark, true);
  assert.equal(boot({ search: "?isPreApp=1", saved: "light", systemDark: true }).theme, "light");
  assert.equal(boot({ search: "?theme=dark", channel: true }).theme, "dark");
  // Storage off inside a WebView: the attribute is still written, so the dark tokens never follow the phone.
  const off = boot({ channel: true, storageThrows: true, systemDark: true });
  assert.equal(off.theme, "light");
  assert.equal(off.js, true);
  for (const systemDark of [true, false]) assert.equal(boot({ storageThrows: true, systemDark }).theme, systemDark ? "dark" : "light");
});

test("the host cookie is a session cookie holding one word", () => {
  assert.equal(hostCookieAssignment(), `${HOST_COOKIE}=mepass; Path=/; SameSite=Lax`);
  assert.doesNotMatch(hostCookieAssignment(), /Max-Age|Expires/);
  assert.equal(parseHostCookie("mepass"), true);
  for (const bad of [undefined, null, "", "MEPASS ", "other"]) assert.equal(parseHostCookie(bad), false, String(bad));
});

test("the server knows ME Pass on the first request from its query or a user agent naming it, and nothing broader", () => {
  assert.equal(hostOnRequest("?isPreApp=true&env=REVIEWING&version=1.0.0", "Mozilla/5.0"), true);
  assert.equal(hostOnRequest("?env=REVIEWING", undefined), true);
  assert.equal(hostOnRequest("", "Mozilla/5.0 (iPhone) MEPass/4.6.0"), true);
  assert.equal(hostOnRequest("", "Mozilla/5.0 (Linux; Android 14) ME Pass"), true);
  for (const [search, agent] of [["", "Mozilla/5.0 (iPhone) Safari"], ["?version=1.0.0", null], ["?env=PRODUCTION", "Mozilla/5.0"], ["", "Mozilla/5.0 timepass/1"]] as const) {
    assert.equal(hostOnRequest(search, agent), false, `${search} ${agent}`);
  }
});

/* ---------------------------------------------------------------- the network */

test("the network: the person's choice, then ME Pass on Mainnet once Tab is live there, then the deployment's default", () => {
  const testnet = "mechain_400-1";
  const mainnet = "me-chain";
  assert.equal(hostDefaultNetwork(true, true), "mainnet");
  assert.equal(hostDefaultNetwork(true, false), undefined);
  assert.equal(hostDefaultNetwork(false, true), undefined);
  assert.equal(resolveChainId({ cookie: undefined, inMePass: true, mainnetLive: true, fallback: testnet }), mainnet);
  assert.equal(resolveChainId({ cookie: undefined, inMePass: true, mainnetLive: false, fallback: testnet }), testnet);
  assert.equal(resolveChainId({ cookie: undefined, inMePass: false, mainnetLive: true, fallback: testnet }), testnet);
  assert.equal(resolveChainId({ cookie: "testnet", inMePass: true, mainnetLive: true, fallback: testnet }), testnet);
  assert.equal(resolveChainId({ cookie: "mainnet", inMePass: false, mainnetLive: false, fallback: testnet }), mainnet);
  assert.equal(resolveChainId({ cookie: "junk", inMePass: true, mainnetLive: true, fallback: testnet }), mainnet);
});

test("Tab is live on a network when its tab book is deployed there, from the generated table or an override", () => {
  const BOOK = "me1mmcu5h7zfg9e7ptzqh8hfvaphr95etlr07cfqjt8jattjpklfpts8wfccq";
  const PROBE = "me1tqwwyth34550lg2437m05mjnjp8w7h5ka7m70jtzpxn4uh2ktsmquphkcj";
  const table = { testnet: { "tab-book": BOOK }, mainnet: { probe: PROBE } };
  assert.equal(tabLive(resolveContracts("mainnet", {}, table)), false);
  assert.equal(tabLive(resolveContracts("testnet", {}, table)), true);
  assert.equal(tabLive(resolveContracts("mainnet", {}, { ...table, mainnet: { probe: PROBE, "tab-book": BOOK } })), true);
  assert.equal(tabLive(resolveContracts("mainnet", { NEXT_PUBLIC_TAB_BOOK_MAINNET: BOOK }, table)), true);
});

/* ---------------------------------------------------------------- ME Pass on Testnet */

const FOUND = { state: "ready" as const, value: { found: true as const, id: { did: "2612129581100", address: ADDR, active: true, kycLevel: 2, regionId: "ken", subAccount: "" } } };

test("gate: ME Pass on Testnet with no owner record is not offered Register", () => {
  const base = {
    wallet: { status: "connected" as const, address: ADDR, signer: { kind: "mepass" } as never },
    contracts: { "tab-book": ADDR },
    owner: { state: "ready" as const, value: null },
    networkName: "ME Network Testnet",
  };
  assert.deepEqual(gateOf({ ...base, network: "testnet", mainnetLive: false }), { kind: "mepass-testnet", mainnetLive: false });
  assert.equal(gateOf({ ...base, network: "mainnet", mainnetLive: false }).kind, "not-registered");
  assert.equal(gateOf({ ...base, network: "testnet", wallet: { ...base.wallet, signer: { kind: "keplr" } as never } }).kind, "not-registered");
  const soon = html(<GateView gate={{ kind: "mepass-testnet", mainnetLive: false }} />);
  assert.match(soon, /No owner record here on Testnet/);
  assert.match(soon, /Registering here would be a Testnet call, which ME Pass cannot sign/);
  assert.match(soon, /Your ME ID is on Mainnet; the wallet test works there/);
  assert.match(soon, /href="\/identity"/);
  assert.doesNotMatch(soon, /Register</);
  assert.match(html(<GateView gate={{ kind: "mepass-testnet", mainnetLive: true }} />), /where Tab is live: register there/);
});

test("identity: ME Pass on Testnet shows the Mainnet ME ID, the way to Mainnet and the wallet test, never the red refusal or Register", () => {
  const props = { networkName: "ME Network Testnet", address: ADDR, bookDeployed: true, guardian: "", onGuardian: noop, onRegister: noop, onRetry: noop };
  const page = html(
    <IdentityView
      {...props}
      identity={{ state: "ready", value: { found: false } }}
      owner={{ state: "ready", value: null }}
      guardDid=""
      onGuardDid={noop}
      onGuardFreeze={noop}
      mepassMainnet={{ identity: FOUND, mainnetLive: false, switching: false, onSwitch: noop }}
    />,
  );
  assert.match(page, /ME Pass signs on Mainnet/);
  assert.match(page, /ME ID, read on Mainnet/);
  assert.match(page, /Verified human, KYC level 2, region Kenya/);
  assert.match(page, /2612129581100/);
  assert.match(page, /This app runs on Testnet, which ME Pass cannot sign for/);
  assert.match(page, /Switch to Mainnet/);
  assert.match(page, /href="\/connect#test-wallet"/);
  for (const absent of [/This address has no ME ID/, /Register as an owner/, /Freeze their agents/, /Refused/]) assert.doesNotMatch(page, absent);
  const loading = html(<IdentityView {...props} identity={{ state: "idle" }} owner={{ state: "idle" }} mepassMainnet={{ identity: { state: "loading" }, mainnetLive: false, switching: false, onSwitch: noop }} />);
  assert.match(loading, /your ME ID on Mainnet/);
  const failed = html(<IdentityView {...props} identity={{ state: "idle" }} owner={{ state: "idle" }} mepassMainnet={{ identity: { state: "error", message: "The node timed out." }, mainnetLive: false, switching: false, onSwitch: noop }} />);
  assert.match(failed, /could not be read just now/);
  const live = html(<IdentityView {...props} identity={{ state: "idle" }} owner={{ state: "idle" }} mepassMainnet={{ identity: FOUND, mainnetLive: true, switching: false, onSwitch: noop }} />);
  assert.match(live, /Tab is live on Mainnet: switch to Mainnet to register/);
});

test("the ME Pass banner names Mainnet and offers it; a screen whose contract is missing says so plainly", () => {
  const banner = html(<MePassNetworkBannerView mainnetLive={false} pending={false} onSwitch={noop} />);
  assert.match(banner, /ME Pass signs on Mainnet\. Here on Testnet you can look around/);
  assert.match(banner, /Switch to Mainnet/);
  assert.match(banner, /min-h-11/);
  assert.notEqual(mepassTestnetWords(true), mepassTestnetWords(false));
  const soon = html(<NotDeployed contract="the tab book" network="ME Network Mainnet" />);
  assert.match(soon, /Not on ME Network Mainnet/);
  assert.match(soon, /which is not deployed on ME Network Mainnet, so nothing is shown/);
  for (const stale of [/launch is coming/, / yet/]) assert.doesNotMatch(soon, stale);
  assert.match(html(<NotDeployed contract="the tab book" network="ME Network Testnet" />), /Not on ME Network Testnet/);
});

test("the network switch has 44 px halves where a finger presses it", () => {
  assert.match(html(<NetworkSwitchView selected="testnet" size="comfortable" />), /min-h-11/);
  assert.doesNotMatch(html(<NetworkSwitchView selected="testnet" />), /min-h-11/);
});

/* ---------------------------------------------------------------- toasts */

const input = (n: number, patch: Partial<Toast> = {}) => ({ tone: "info" as const, title: `t${n}`, ...patch });

test("toasts: at most three, the oldest leaves first, a key replaces its own toast, and closing removes one", () => {
  let list: readonly Toast[] = [];
  for (let n = 1; n <= 5; n += 1) list = addToast(list, input(n), n);
  assert.equal(list.length, MAX_TOASTS);
  assert.deepEqual(list.map((toast) => toast.title), ["t3", "t4", "t5"]);
  list = addToast(list, input(6, { key: "node", tone: "error" }), 6);
  list = addToast(list, input(7, { key: "node", tone: "success", title: "back" }), 7);
  assert.deepEqual(list.map((toast) => toast.title), ["t4", "t5", "back"]);
  assert.deepEqual(removeToast(list, 7).map((toast) => toast.id), [4, 5]);
});

test("toasts: 4 s by default, 5 s for warnings and errors, 8 s for an error with an action, and a given time is kept sane", () => {
  assert.equal(toastDuration({ tone: "success", title: "x" }), 4_000);
  assert.equal(toastDuration({ tone: "info", title: "x" }), 4_000);
  assert.equal(toastDuration({ tone: "warning", title: "x" }), 5_000);
  assert.equal(toastDuration({ tone: "error", title: "x" }), 5_000);
  assert.equal(toastDuration({ tone: "error", title: "x", action: { label: "Retry", onClick: noop } }), 8_000);
  assert.equal(toastDuration({ tone: "info", title: "x", durationMs: 100 }), 2_000);
  assert.equal(toastDuration({ tone: "info", title: "x", durationMs: 60_000 }), 15_000);
});

test("toast words: sent, done with the block and the explorer, refused with the chain's reason, and wallet answers", () => {
  const explorer = "https://explorer.mec.me";
  const hash = "AB".repeat(32);
  assert.equal(txLink(explorer, hash), `${explorer}/en-US/transactions/${hash}`);
  const sent = txToast("Settle a tab", { hash, phase: "pending", checks: 0 }, explorer);
  assert.deepEqual([sent.tone, sent.title, sent.key], ["info", "Settle a tab: sent", `tx-${hash}`]);
  const done = txToast("Settle a tab", { hash, phase: "final", height: 16600001, checks: 3 }, explorer);
  assert.equal(done.tone, "success");
  assert.equal(done.body, "ME Network confirmed it in block 16,600,001.");
  assert.equal(done.action?.href, txLink(explorer, hash));
  const refused = txToast("Open a dispute", { hash, phase: "failed", reason: "failed to execute message; message index: 0: dispute window closed: execute wasm contract failed", checks: 2 }, explorer);
  assert.equal(refused.tone, "error");
  assert.equal(refused.body, "Dispute window closed. Nothing changed; only the network fee was spent.");
  assert.equal(txToast("x", { hash, phase: "not_found", checks: 9 }, explorer).tone, "warning");
  assert.equal(plainReason("x".repeat(400)).length, 180);
  const declined = signerErrorToast({ code: "rejected", message: "You declined", hint: "Press Sign again when ready." }, "Settle a tab");
  assert.deepEqual([declined.tone, declined.title, declined.body], ["warning", "Settle a tab: you declined in the wallet", "Press Sign again when ready."]);
  const missing = signerErrorToast({ code: "unavailable", message: "Keplr is not installed in this browser.", hint: "Install it from the Chrome Web Store, reload, and connect again." }, "Connecting the wallet");
  assert.deepEqual([missing.tone, missing.title], ["error", "Keplr is not installed in this browser."]);
});

test("toast card: a status or an alert, a 44 px close, the action, and a line that runs for the toast's life", () => {
  const ok = html(<ToastCard toast={{ id: 1, tone: "success", title: "Copied", body: "The address is on your clipboard.", durationMs: 4_000 }} onClose={noop} reducedMotion={false} />);
  assert.match(ok, /role="status"/);
  assert.match(ok, /Done: <\/span>Copied/);
  assert.match(ok, /animation-duration:4000ms/);
  assert.match(ok, /aria-label="Close this message"[^>]*size-11|size-11[^>]*aria-label="Close this message"/);
  const down = html(
    <ToastCard
      toast={{ id: 2, tone: "error", title: "ME Network's node is not answering", body: "Please try again.", action: { label: "Retry", onClick: noop }, durationMs: 8_000 }}
      onClose={noop}
      reducedMotion={false}
    />,
  );
  assert.match(down, /role="alert"/);
  assert.match(down, />Retry</);
  const link = html(<ToastCard toast={{ id: 3, tone: "success", title: "Done", action: { label: "View on the explorer", href: "https://explorer.mec.me/x", external: true }, durationMs: 4_000 }} onClose={noop} reducedMotion />);
  assert.match(link, /href="https:\/\/explorer.mec.me\/x" target="_blank"/);
});

test("a lasting state (node down, indexer not answering) toasts at most once per two minutes across page loads", () => {
  assert.equal(mayShowAgain(undefined, 1_000_000, 120_000), true);
  assert.equal(mayShowAgain(1_000_000, 1_060_000, 120_000), false);
  assert.equal(mayShowAgain(1_000_000, 1_120_000, 120_000), true);
  assert.equal(mayShowAgain(Number.NaN, 1_000_000, 120_000), true);
  // A clock that went backwards never silences a toast for good.
  assert.equal(mayShowAgain(2_000_000, 1_000_000, 120_000), true);
});
