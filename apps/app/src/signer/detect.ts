/**
 * Which signers this browser offers, in the order Tab prefers them.
 *
 * 1. Inside the ME Pass container: any of its five JSBridge channels.
 * 2. The Meta Earth Wallet extension (`window.meWallet`).
 * 3. Keplr.
 *
 * Pure over a window-like object, so a test hands it a fake one.
 */

import type { SignerKind } from "./types";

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
    get: (w) => ((w["webkit"] as { messageHandlers?: { jsToApp?: unknown } } | undefined)?.messageHandlers?.jsToApp),
    fn: "postMessage",
  },
  { name: "window.jsToApp", get: (w) => w["jsToApp"], fn: "postMessage" },
  { name: "window.JSBright", get: (w) => w["JSBright"], fn: "postMessage" },
  { name: "window.MyKotlinObject", get: (w) => w["MyKotlinObject"], fn: "postMessage" },
];

/** The first usable ME Pass channel, or `undefined` outside the container. */
export function findBridgeChannel(win: object): BridgeChannel | undefined {
  const w = win as Record<string, unknown>;
  for (const spec of CHANNELS) {
    let target: unknown;
    try {
      target = spec.get(w);
    } catch {
      target = undefined;
    }
    if (target === null || target === undefined) continue;
    const method = (target as Record<string, unknown>)[spec.fn];
    if (typeof method !== "function") continue;
    const bound = target as Record<string, (...args: unknown[]) => unknown>;
    return {
      name: spec.name,
      post: (payload) => (spec.fn === "callHandler" ? bound[spec.fn]?.("jsToApp", payload) : bound[spec.fn]?.(payload)),
    };
  }
  return undefined;
}

export interface DetectedSigner {
  readonly kind: Exclude<SignerKind, "cosmjs">;
  readonly available: boolean;
  /** Why it is not available, in words. */
  readonly reason: string | undefined;
}

const has = (value: unknown, ...methods: string[]): boolean =>
  typeof value === "object" && value !== null && methods.every((method) => typeof (value as Record<string, unknown>)[method] === "function");

/** Every signer the app knows, in preference order, with whether this browser has it. */
export function detectSigners(win: object): readonly DetectedSigner[] {
  const w = win as Record<string, unknown>;
  const channel = findBridgeChannel(win);
  return [
    { kind: "mepass", available: channel !== undefined, reason: channel === undefined ? "Open Tab inside the ME Pass app to sign with it." : undefined },
    {
      kind: "mewallet",
      available: has(w["meWallet"], "connect", "requestTransaction"),
      reason: has(w["meWallet"], "connect", "requestTransaction") ? undefined : "The Meta Earth Wallet extension is not installed in this browser.",
    },
    {
      kind: "keplr",
      available: has(w["keplr"], "experimentalSuggestChain", "getKey"),
      reason: has(w["keplr"], "experimentalSuggestChain", "getKey") ? undefined : "Keplr is not installed in this browser.",
    },
  ];
}

/** The signer Tab would pick on its own, or `undefined` when there is none. */
export function preferredSigner(win: object): DetectedSigner["kind"] | undefined {
  return detectSigners(win).find((signer) => signer.available)?.kind;
}
