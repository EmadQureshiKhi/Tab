/**
 * Connecting a wallet.
 *
 * Each wallet's code is loaded when it is asked for. Keplr and a key of your
 * own build and sign transactions here, which takes a signing library many
 * times the size of everything else in this package; a page whose visitors use
 * ME Pass or its extension never downloads it.
 */

import { absenceReason, walletPresent } from "./detect.js";
import { fail, thrownText, type Result } from "./error.js";
import type { MeWalletApi } from "./extension.js";
import type { KeplrApi } from "./keplr.js";
import type { KeySecret, KeyWalletOptions } from "./key.js";
import type { LandOptions } from "./tx.js";
import type { KeyStyle, MeWallet, SigningWallet, WalletKind } from "./wallet.js";

export interface ConnectOptions extends LandOptions {
  /** Your app's name, used in the sentences an error carries. */
  readonly appName?: string | undefined;
  /**
   * Keplr only: the address style the person's ME Pass shows. Default `evm`,
   * which ME Pass gives every new wallet since 4.6.
   */
  readonly keyStyle?: KeyStyle | undefined;
  /**
   * The extension only: the address it shared on an earlier visit. Connecting
   * then opens no window; the extension still asks before it signs anything.
   */
  readonly address?: string | undefined;
  /** ME Pass only: how long to wait for the person to approve a signature. Default 120 s. */
  readonly signTimeoutMs?: number | undefined;
  /** The window the wallet lives in. Default: this page's. */
  readonly window?: object | undefined;
}

const INSTALL: Readonly<Record<WalletKind, string>> = {
  mepass: "Open this page from the ME Pass app.",
  mewallet: "Install it from the Chrome Web Store, reload, and connect again.",
  keplr: "Install it from the Chrome Web Store, reload, and connect again.",
};

/** Anything thrown on the way (a chunk that did not load, a wallet that misbehaved) as an error to show. */
const unexpected = (error: unknown) => fail("unavailable", `The wallet could not be connected: ${thrownText(error)}`, "Reload the page and try again.");

/**
 * Connects one wallet, asking the person where the wallet asks. Call it from a
 * click: the extension and Keplr open windows, which a browser blocks
 * otherwise. It never throws.
 */
export async function connectWallet(kind: "keplr", options: ConnectOptions): Promise<Result<SigningWallet>>;
export async function connectWallet(kind: WalletKind, options: ConnectOptions): Promise<Result<MeWallet>>;
export async function connectWallet(kind: WalletKind, options: ConnectOptions): Promise<Result<MeWallet>> {
  if (!Object.hasOwn(INSTALL, kind)) return fail("bad_input", `${JSON.stringify(kind)} is not a wallet this package knows.`, `Pass one of ${Object.keys(INSTALL).join(", ")}.`);
  // Plain JavaScript can leave out what the types require.
  if (typeof options !== "object" || options === null) return fail("bad_input", "No network was named.", 'Pass `{ network: "testnet" }` or `{ network: "mainnet" }`.');
  const win = options.window ?? globalThis;
  if (!walletPresent(kind, win)) return fail("unavailable", absenceReason(kind, options.appName), INSTALL[kind]);
  try {
    if (kind === "mepass") return await (await import("./mepass/wallet.js")).connectMePass(win, options);
    if (kind === "mewallet") return await (await import("./extension.js")).connectExtension((win as { meWallet: MeWalletApi }).meWallet, options);
    return await (await import("./keplr.js")).connectKeplr((win as { keplr: KeplrApi }).keplr, options);
  } catch (error) {
    return unexpected(error);
  }
}

/** A wallet over a key this process holds, for a script or a back end. It never throws. */
export async function keyWallet(secret: KeySecret, options: KeyWalletOptions): Promise<Result<SigningWallet>> {
  try {
    return await (await import("./key.js")).openKeyWallet(secret, options);
  } catch (error) {
    return unexpected(error);
  }
}
