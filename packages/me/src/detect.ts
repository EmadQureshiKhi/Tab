/** Which wallets this browser offers. */

import { findBridgeChannel } from "./mepass/channel.js";
import { WALLETS, type WalletKind } from "./wallet.js";
import { appWords } from "./words.js";

export interface DetectedWallet {
  readonly kind: WalletKind;
  readonly name: string;
  readonly available: boolean;
  /** Why it is not available, as a sentence for the person. */
  readonly reason: string | undefined;
}

export interface DetectOptions {
  /** The app's name, for the sentences. */
  readonly appName?: string | undefined;
  /** The window to look in. Default: this page's. */
  readonly window?: object | undefined;
}

const has = (value: unknown, ...methods: string[]): boolean =>
  typeof value === "object" && value !== null && methods.every((method) => typeof (value as Record<string, unknown>)[method] === "function");

/** Whether `win` carries what a wallet kind needs. */
export function walletPresent(kind: WalletKind, win: object): boolean {
  const w = win as Record<string, unknown>;
  if (kind === "mepass") return findBridgeChannel(win) !== undefined;
  return kind === "mewallet" ? has(w["meWallet"], "connect", "requestTransaction") : has(w["keplr"], "experimentalSuggestChain", "getKey");
}

/** Why a wallet that is not here is not here. */
export function absenceReason(kind: WalletKind, appName: string | undefined): string {
  if (kind === "mepass") return `Open ${appWords(appName).name} inside the ME Pass app to sign with it.`;
  return kind === "mewallet" ? "The Meta Earth Wallet extension is not installed in this browser." : "Keplr is not installed in this browser.";
}

/**
 * Every wallet, in the order to prefer them (ME Pass where the page is open
 * inside it, then its extension, then Keplr), with whether it is here.
 *
 * Extensions and ME Pass add themselves while the page loads, so look when the
 * person presses Connect, or once more after the `load` event. On a server
 * nothing is available.
 */
export function detectWallets(options: DetectOptions = {}): readonly DetectedWallet[] {
  const win = options.window ?? globalThis;
  return (["mepass", "mewallet", "keplr"] as const).map((kind) => {
    const available = walletPresent(kind, win);
    return { kind, name: WALLETS[kind].name, available, reason: available ? undefined : absenceReason(kind, options.appName) };
  });
}
