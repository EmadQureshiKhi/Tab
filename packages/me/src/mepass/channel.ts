/**
 * Finding the ME Pass app around a page.
 *
 * ME Pass opens a page in its own WebView and gives it one of five channels,
 * depending on the phone and the version. It may add the channel after the
 * page has started (Flutter announces it with the
 * `flutterInAppWebViewPlatformReady` event), so look again when that fires.
 */

/** One ME Pass bridge channel and how to post to it. */
export interface BridgeChannel {
  readonly name: string;
  post(payload: string): unknown;
}

interface ChannelSpec {
  readonly name: string;
  readonly get: (w: Record<string, unknown>) => unknown;
  readonly fn: "callHandler" | "postMessage";
}

const CHANNELS: readonly ChannelSpec[] = [
  { name: "window.flutter_inappwebview", get: (w) => w["flutter_inappwebview"], fn: "callHandler" },
  {
    name: "window.webkit.messageHandlers.jsToApp",
    get: (w) => (w["webkit"] as { messageHandlers?: { jsToApp?: unknown } } | undefined)?.messageHandlers?.jsToApp,
    fn: "postMessage",
  },
  { name: "window.jsToApp", get: (w) => w["jsToApp"], fn: "postMessage" },
  { name: "window.JSBright", get: (w) => w["JSBright"], fn: "postMessage" },
  { name: "window.MyKotlinObject", get: (w) => w["MyKotlinObject"], fn: "postMessage" },
];

/** What a channel is, or `undefined`: a host object may throw when it is touched. */
function targetOf(win: object, spec: ChannelSpec): unknown {
  try {
    return spec.get(win as Record<string, unknown>) ?? undefined;
  } catch {
    return undefined;
  }
}

/** The first usable ME Pass channel, or `undefined` outside ME Pass. */
export function findBridgeChannel(win: object): BridgeChannel | undefined {
  for (const spec of CHANNELS) {
    const target = targetOf(win, spec) as Record<string, (...args: unknown[]) => unknown> | undefined;
    if (typeof target?.[spec.fn] !== "function") continue;
    return {
      name: spec.name,
      post: (payload) => (spec.fn === "callHandler" ? target[spec.fn]?.("jsToApp", payload) : target[spec.fn]?.(payload)),
    };
  }
  return undefined;
}

/** Whether `win` is a page open inside the ME Pass app. */
export const inMePass = (win: object = globalThis): boolean => findBridgeChannel(win) !== undefined;

/** Whether each of the five channels is there, for a diagnostics page. */
export const channelPresence = (win: object): readonly { readonly name: string; readonly present: boolean }[] =>
  CHANNELS.map((spec) => ({ name: spec.name, present: targetOf(win, spec) !== undefined }));
