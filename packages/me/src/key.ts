/** A wallet over a key this process holds: a script, a back end, an agent. */

import { keySigner, MeKey, MeSigningClient } from "@tabai/chain/signing";

import { fail, ok, type Result } from "./error.js";
import { openChain } from "./keplr.js";
import { resolveNetwork } from "./network.js";
import { signingWallet } from "./pipeline.js";
import type { LandOptions } from "./tx.js";
import type { KeyStyle, SigningWallet } from "./wallet.js";

/** What the key is made from. Read it from a file or a secret store: never write it in code, and never send it to a page. */
export type KeySecret = { readonly mnemonic: string } | { readonly privateKey: Uint8Array };

export interface KeyWalletOptions extends LandOptions {
  /**
   * Which of the key's two addresses to use. Default `standard`. To act as an
   * address ME Pass shows since 4.6, pass `evm`.
   */
  readonly keyStyle?: KeyStyle | undefined;
  /** The account under a mnemonic (m/44'/118'/0'/0/index). Default 0. */
  readonly index?: number | undefined;
}

export async function openKeyWallet(secret: KeySecret, options: KeyWalletOptions, open: typeof openChain = openChain): Promise<Result<SigningWallet>> {
  const config = resolveNetwork(options, ["rpcUrl", "restUrl"]);
  if (!config.ok) return config;
  // Plain JavaScript can pass an unset variable, and must be told so without the key code tripping over it.
  const given = secret as { readonly mnemonic?: unknown; readonly privateKey?: unknown } | undefined;
  if (typeof given?.mnemonic !== "string" && !(given?.privateKey instanceof Uint8Array)) {
    return fail("bad_input", "No key was given.", "Pass `{ mnemonic }` with the phrase as text, or `{ privateKey }` with its 32 bytes.");
  }
  const style = options.keyStyle ?? "standard";
  const kind = style === "evm" ? "ethsecp256k1" : "secp256k1";
  const key = "mnemonic" in secret ? await MeKey.fromMnemonic(secret.mnemonic, { kind, index: options.index ?? 0 }) : MeKey.fromPrivateKey(secret.privateKey, { kind });
  // The reason never carries the secret itself.
  if (!key.ok) return fail("bad_input", `The key could not be read: ${key.error.message}.`, "Check the file or the secret it comes from.");
  const chain = await open(config.value);
  return chain.ok ? ok(signingWallet("key", new MeSigningClient(chain.value, keySigner(key.value)), style, options)) : chain;
}
