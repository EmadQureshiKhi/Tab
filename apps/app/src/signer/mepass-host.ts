/**
 * Tab inside the ME Pass app: finding the host, one log for every bridge call,
 * links that would open a new window, and the facts the diagnostics page shows.
 *
 * ME Pass loads Tab in its WebView as a mini program. Its bridge channel can be
 * injected after the page starts (Flutter announces it with
 * `flutterInAppWebViewPlatformReady`), so detection runs more than once.
 *
 * A WebView has no tabs: a link with `target="_blank"` either does nothing or
 * replaces the mini program. Inside ME Pass such links go through the bridge's
 * documented `openLink` with `type: "external"`, which opens the phone's
 * browser; if ME Pass refuses, the link opens in place instead.
 */

import { findBridgeChannel } from "./detect";
import { observeSharedBridges, sharedBridge, maskBridgeText } from "./mepass";
import { lineFromTrace, MePassLog, type LogLine, type LogStorage } from "./mepass-log";

/** Set on `<html>` while Tab runs inside ME Pass, for styles and tests. */
export const HOST_ATTRIBUTE = "data-host";
export const HOST_VALUE = "mepass";

/** Whether `win` is inside the ME Pass container (one of its channels is present). */
export function inMePass(win: object): boolean {
  return findBridgeChannel(win) !== undefined;
}

/** Seconds the ME Pass check waits for a signature: `?timeout=` between 5 and 600, else 120. */
export function timeoutSeconds(raw: string | undefined): number {
  const value = Number(raw);
  if (raw === undefined || raw.trim() === "" || !Number.isFinite(value)) return 120;
  return Math.min(600, Math.max(5, Math.round(value)));
}

/* ------------------------------------------------------------------ the log */

let appLogInstance: MePassLog | undefined;

function browserStorage(): LogStorage | undefined {
  try {
    const storage = window.localStorage;
    const probe = "tab-storage-probe";
    storage.setItem(probe, "1");
    storage.removeItem(probe);
    return storage;
  } catch {
    return undefined;
  }
}

/** The page's one ME Pass log, fed by every shared bridge. Browser only. */
export function appLog(): MePassLog {
  if (appLogInstance !== undefined) return appLogInstance;
  const log = new MePassLog(browserStorage());
  observeSharedBridges((entry) => log.add(lineFromTrace(entry)));
  appLogInstance = log;
  return log;
}

/** Adds one line written by the page, not the bridge. */
export function note(source: string, text: string, raw?: unknown): void {
  const line: LogLine = { at: Date.now(), source, text, ...(raw === undefined ? {} : { raw: typeof raw === "string" ? raw : maskBridgeText(raw) }) };
  appLog().add(line);
}

/* ------------------------------------------------------------------ links */

/** Whether a click on `anchor` would try to open a new window that Tab should route instead. */
export function opensNewWindow(anchor: { getAttribute(name: string): string | null; href: string }, pageOrigin: string): boolean {
  const target = anchor.getAttribute("target");
  if (target === null || target === "" || target === "_self" || target === "_parent" || target === "_top") return false;
  let url: URL;
  try {
    url = new URL(anchor.href, pageOrigin);
  } catch {
    return false;
  }
  return url.protocol === "https:" || url.protocol === "http:";
}

/**
 * Opens `url` in the phone's browser through ME Pass. Falls back to opening it
 * in place when ME Pass refuses or cannot take the call; silence is left alone,
 * because ME Pass may open the link without answering.
 */
export async function openOutside(win: Window, url: string): Promise<"bridge" | "in_place"> {
  const bridge = sharedBridge(win);
  if (bridge === undefined) {
    win.location.assign(url);
    return "in_place";
  }
  try {
    const answer = await bridge.call("openLink", { type: "external", url }, { timeoutMs: 5_000 });
    if (answer["result"] === false || answer["result"] === "false") {
      note("app", `ME Pass refused openLink for ${url}; opening it in place`);
      win.location.assign(url);
      return "in_place";
    }
    return "bridge";
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "timeout") return "bridge";
    note("app", `openLink failed (${error instanceof Error ? error.message : String(error)}); opening ${url} in place`);
    win.location.assign(url);
    return "in_place";
  }
}

/** Routes every new-window link on the page through {@link openOutside}; returns the remover. */
export function routeNewWindowLinks(win: Window): () => void {
  const onClick = (event: MouseEvent) => {
    if (event.defaultPrevented || event.button !== 0) return;
    const target = event.target as Element | null;
    const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null | undefined;
    if (anchor === null || anchor === undefined) return;
    if (!opensNewWindow(anchor, win.location.origin)) return;
    event.preventDefault();
    void openOutside(win, anchor.href);
  };
  win.document.addEventListener("click", onClick, true);
  return () => win.document.removeEventListener("click", onClick, true);
}

/* ------------------------------------------------------------------ what the page can see */

const SENSITIVE_PARAM = /(token|code|auth|session|secret|key|sign|ticket|password)/i;

/** The page's query string with every value that could be a secret replaced by its length. */
export function maskedQuery(search: string): string {
  const params = new URLSearchParams(search);
  const parts: string[] = [];
  for (const [key, value] of params) {
    parts.push(SENSITIVE_PARAM.test(key) ? `${key}=<masked: ${value.length} characters>` : `${key}=${value}`);
  }
  return parts.length === 0 ? "(none)" : parts.join("&");
}

export interface EnvironmentFacts {
  readonly channels: readonly { readonly name: string; readonly present: boolean }[];
  readonly userAgent: string;
  readonly viewport: string;
  readonly pixelRatio: number;
  readonly safeArea: string;
  /** The masthead's top padding: the status bar plus, inside ME Pass, the host's own bar. */
  readonly mastheadTop: string;
  readonly colorScheme: "dark" | "light";
  readonly themeInUse: "dark" | "light";
  /** How the boot script found ME Pass before the first paint (`data-host-found`), or "not before the first paint". */
  readonly hostFoundBy: string;
  /** The theme the person chose and Tab stored (`light`, `dark`), or `none`: a stored dark choice wins inside ME Pass too. */
  readonly savedTheme: string;
  readonly query: string;
  readonly path: string;
  readonly storage: boolean;
  readonly cookies: boolean;
  readonly meConnectInstalled: boolean;
}

const CHANNEL_NAMES = [
  "window.flutter_inappwebview",
  "window.webkit.messageHandlers.jsToApp",
  "window.jsToApp",
  "window.JSBright",
  "window.MyKotlinObject",
] as const;

/** Whether each of the five channels is present, checked one at a time. */
export function channelPresence(win: object): readonly { readonly name: string; readonly present: boolean }[] {
  const w = win as Record<string, unknown>;
  const probes: Record<(typeof CHANNEL_NAMES)[number], () => unknown> = {
    "window.flutter_inappwebview": () => w["flutter_inappwebview"],
    "window.webkit.messageHandlers.jsToApp": () => (w["webkit"] as { messageHandlers?: { jsToApp?: unknown } } | undefined)?.messageHandlers?.jsToApp,
    "window.jsToApp": () => w["jsToApp"],
    "window.JSBright": () => w["JSBright"],
    "window.MyKotlinObject": () => w["MyKotlinObject"],
  };
  return CHANNEL_NAMES.map((name) => {
    let present = false;
    try {
      const value = probes[name]();
      present = value !== undefined && value !== null;
    } catch {
      present = false;
    }
    return { name, present };
  });
}

/** The safe-area insets the page gets, measured through CSS. */
function measureSafeArea(doc: Document): string {
  const probe = doc.createElement("div");
  probe.style.cssText =
    "position:fixed;visibility:hidden;pointer-events:none;padding-top:env(safe-area-inset-top);padding-right:env(safe-area-inset-right);padding-bottom:env(safe-area-inset-bottom);padding-left:env(safe-area-inset-left)";
  doc.body.appendChild(probe);
  const style = getComputedStyle(probe);
  const text = `top ${style.paddingTop}, right ${style.paddingRight}, bottom ${style.paddingBottom}, left ${style.paddingLeft}`;
  probe.remove();
  return text;
}

/** Everything about the page's surroundings the diagnostics page reports. Browser only. */
export function environmentFacts(win: Window): EnvironmentFacts {
  let storage = false;
  try {
    win.localStorage.setItem("tab-storage-probe", "1");
    win.localStorage.removeItem("tab-storage-probe");
    storage = true;
  } catch {
    storage = false;
  }
  return {
    channels: channelPresence(win),
    userAgent: win.navigator.userAgent,
    viewport: `${win.innerWidth} x ${win.innerHeight} CSS px`,
    pixelRatio: win.devicePixelRatio,
    safeArea: measureSafeArea(win.document),
    mastheadTop: (() => {
      const masthead = win.document.querySelector("[data-shell='masthead']");
      return masthead === null ? "no masthead" : getComputedStyle(masthead).paddingTop;
    })(),
    colorScheme: win.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
    themeInUse: win.document.documentElement.classList.contains("dark") ? "dark" : "light",
    hostFoundBy: win.document.documentElement.getAttribute("data-host-found") ?? "not before the first paint",
    savedTheme: (() => {
      try {
        return win.localStorage.getItem("tab-theme") ?? "none";
      } catch {
        return "unreadable";
      }
    })(),
    query: maskedQuery(win.location.search),
    path: win.location.pathname,
    storage,
    cookies: win.navigator.cookieEnabled,
    meConnectInstalled: typeof (win as unknown as { MeConnect?: unknown }).MeConnect === "function",
  };
}

/* ------------------------------------------------------------------ transactions */

/** What a transaction lookup found, in the fields the ME Pass test needs. */
export interface TxFacts {
  readonly code: number | undefined;
  readonly height: string | undefined;
  readonly gas: string;
  readonly fee: string;
  readonly feePayer: string;
  readonly feeGranter: string;
  readonly signerKeyType: string;
  readonly messageType: string;
  readonly sender: string;
  readonly contract: string;
  readonly rawLog: string;
  /** The probe's own event attributes (`wasm` events), as `key=value`. */
  readonly contractEvents: readonly string[];
}

const text = (value: unknown): string => (typeof value === "string" ? value : value === undefined || value === null ? "" : String(value));

/** Reads the fields of a `/cosmos/tx/v1beta1/txs/{hash}` answer. */
export function txFacts(body: unknown): TxFacts | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const record = body as { tx_response?: Record<string, unknown>; tx?: Record<string, unknown> };
  const response = record.tx_response;
  if (response === undefined || response === null) return undefined;
  const tx = (record.tx ?? response["tx"] ?? {}) as { auth_info?: { fee?: Record<string, unknown>; signer_infos?: { public_key?: Record<string, unknown> }[] }; body?: { messages?: Record<string, unknown>[] } };
  const fee = tx.auth_info?.fee ?? {};
  const amounts = Array.isArray(fee["amount"]) ? (fee["amount"] as { amount?: unknown; denom?: unknown }[]).map((coin) => `${text(coin.amount)} ${text(coin.denom)}`).join(", ") : "";
  const message = tx.body?.messages?.[0] ?? {};
  const events = Array.isArray(response["events"]) ? (response["events"] as { type?: unknown; attributes?: { key?: unknown; value?: unknown }[] }[]) : [];
  const contractEvents = events
    .filter((event) => typeof event.type === "string" && event.type.startsWith("wasm"))
    .flatMap((event) => (event.attributes ?? []).map((attribute) => `${text(event.type)}.${text(attribute.key)}=${text(attribute.value)}`));
  const code = typeof response["code"] === "number" ? response["code"] : Number.isFinite(Number(response["code"])) ? Number(response["code"]) : undefined;
  return {
    code,
    height: response["height"] === undefined ? undefined : text(response["height"]),
    gas: `${text(response["gas_used"]) || "?"} used of ${text(response["gas_wanted"]) || "?"}`,
    fee: amounts === "" ? "(none)" : amounts,
    feePayer: text(fee["payer"]) || "(empty)",
    feeGranter: text(fee["granter"]) || "(empty)",
    signerKeyType: text(tx.auth_info?.signer_infos?.[0]?.public_key?.["@type"]) || "(not shown)",
    messageType: text(message["@type"]) || "(not shown)",
    sender: text(message["sender"]),
    contract: text(message["contract"]),
    rawLog: text(response["raw_log"]),
    contractEvents,
  };
}
