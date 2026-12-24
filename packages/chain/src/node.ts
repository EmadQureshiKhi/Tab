/**
 * `@tabai/chain/node`: everything in the core, plus loading keys from files and
 * the environment. Node only.
 *
 * Keys for agents, the operator, the keeper and the ops wallet come from one of
 * three sources, named by an environment prefix (`KEEPER`, `TAB_AGENT`, ...):
 *
 * - `<PREFIX>_MNEMONIC_FILE`: a file holding the mnemonic, mode 0600 or stricter;
 * - `<PREFIX>_MNEMONIC`: the mnemonic itself;
 * - `<PREFIX>_PRIVATE_KEY`: 32 bytes as 64 hexadecimal digits.
 *
 * A mnemonic or private key is never logged, printed, or put in an error
 * message; errors name the source (a path or a variable), never its content.
 */

import { constants as fsConstants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { fromHex } from "@cosmjs/encoding";
import { causeOf, ok, type Result } from "@tabai/shared";

import { invalidInput } from "./errors.js";
import type { MeKeyKind } from "./address.js";
import { checkMnemonic, generateMnemonic, MeKey } from "./keys.js";

export * from "./index.js";

/** Where a key comes from. */
export type KeySource =
  | { readonly mnemonicFile: string }
  | { readonly mnemonic: string }
  | { readonly privateKeyHex: string };

/** Which key to derive from a source. */
export interface KeyOptions {
  readonly kind?: MeKeyKind;
  /** The account index in `m/44'/118'/0'/0/<index>`; mnemonics only. Default 0. */
  readonly index?: number;
}

/**
 * Reads a mnemonic file. Refuses a file that its group or others may read, and
 * returns only the checked words.
 */
export async function readMnemonicFile(path: string): Promise<Result<string>> {
  let mode: number;
  try {
    mode = (await stat(path)).mode & 0o777;
  } catch (error) {
    return invalidInput(`cannot read the mnemonic file ${path}: ${causeOf(error).message}`);
  }
  if ((mode & 0o077) !== 0) {
    return invalidInput(`the mnemonic file ${path} has mode ${mode.toString(8)}; run chmod 600 on it first`);
  }
  let text: string;
  try {
    const handle = await open(path, "r");
    try {
      text = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    return invalidInput(`cannot read the mnemonic file ${path}: ${causeOf(error).message}`);
  }
  const checked = checkMnemonic(text);
  if (!checked.ok) return invalidInput(`the mnemonic file ${path} does not hold a valid mnemonic`);
  return ok(checked.value);
}

/** Loads one key from a source. */
export async function loadKey(source: KeySource, options: KeyOptions = {}): Promise<Result<MeKey>> {
  if ("privateKeyHex" in source) {
    const hex = source.privateKeyHex.trim().replace(/^0x/i, "");
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) return invalidInput("a private key must be 64 hexadecimal digits");
    return MeKey.fromPrivateKey(fromHex(hex), options.kind === undefined ? {} : { kind: options.kind });
  }
  const mnemonic = "mnemonicFile" in source ? await readMnemonicFile(source.mnemonicFile) : checkMnemonic(source.mnemonic);
  if (!mnemonic.ok) return mnemonic;
  return MeKey.fromMnemonic(mnemonic.value, {
    ...(options.kind === undefined ? {} : { kind: options.kind }),
    ...(options.index === undefined ? {} : { index: options.index }),
  });
}

/**
 * The key source an environment names under `prefix`, or `ok(undefined)` when
 * it names none. Naming more than one is refused, so a stale variable cannot
 * silently choose the key.
 */
export function keySourceFromEnv(env: Readonly<Record<string, string | undefined>>, prefix: string): Result<KeySource | undefined> {
  const value = (suffix: string): string | undefined => {
    const raw = env[`${prefix}_${suffix}`];
    return raw === undefined || raw.trim() === "" ? undefined : raw.trim();
  };
  const sources: KeySource[] = [];
  const file = value("MNEMONIC_FILE");
  const mnemonic = value("MNEMONIC");
  const privateKeyHex = value("PRIVATE_KEY");
  if (file !== undefined) sources.push({ mnemonicFile: file });
  if (mnemonic !== undefined) sources.push({ mnemonic });
  if (privateKeyHex !== undefined) sources.push({ privateKeyHex });
  if (sources.length > 1) {
    return invalidInput(`set only one of ${prefix}_MNEMONIC_FILE, ${prefix}_MNEMONIC and ${prefix}_PRIVATE_KEY`);
  }
  return ok(sources[0]);
}

/** Loads the key an environment names under `prefix`; a missing key is an error naming the variables. */
export async function loadKeyFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  prefix: string,
  options: KeyOptions = {},
): Promise<Result<MeKey>> {
  const source = keySourceFromEnv(env, prefix);
  if (!source.ok) return source;
  if (source.value === undefined) {
    return invalidInput(`no key configured: set ${prefix}_MNEMONIC_FILE, ${prefix}_MNEMONIC or ${prefix}_PRIVATE_KEY`);
  }
  return loadKey(source.value, options);
}

/**
 * Writes a fresh mnemonic to `path` with mode 0600, refusing to overwrite an
 * existing file, and returns the key it derives (never the words). `path` may
 * be a function of the new key's address, for a file named after it.
 */
export async function createMnemonicFile(
  path: string | ((address: string) => string),
  options: KeyOptions & { readonly words?: 12 | 24 } = {},
): Promise<Result<MeKey>> {
  const mnemonic = await generateMnemonic(options.words ?? 24);
  const key = await MeKey.fromMnemonic(mnemonic, {
    ...(options.kind === undefined ? {} : { kind: options.kind }),
    ...(options.index === undefined ? {} : { index: options.index }),
  });
  if (!key.ok) return key;
  const file = typeof path === "string" ? path : path(key.value.address);
  try {
    const handle = await open(file, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
    try {
      await handle.writeFile(`${mnemonic}\n`, "utf8");
      // On disk before anyone is given the address: the key is worth nothing if the file is lost with the power.
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    return invalidInput(`cannot create ${file}: ${causeOf(error).message}`);
  }
  return key;
}
