/**
 * Where a new key's file goes, and whether a commit could publish it.
 *
 * A mnemonic written into the directory a person happens to be in is one
 * `git add .` away from being public, so a new agent key goes to
 * `~/.tab/keys/<network>-<address>.mnemonic` (the directory mode 700, the file
 * mode 600, never over an existing one) unless its owner names another place,
 * and a place inside a git work tree that does not ignore the file is warned
 * about by name.
 */

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

import { causeOf, ok, type Result } from "@tabai/shared";

import { validationError } from "../errors.js";

/** `~/.tab/keys`, under `HOME` when the environment names one. */
export function keyDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const home = env["HOME"]?.trim();
  return join(home === undefined || home === "" ? homedir() : home, ".tab", "keys");
}

/** The default file of a new key: named by network and address, so no two keys share one. */
export const keyFilePath = (directory: string, network: "testnet" | "mainnet", address: string): string => join(directory, `${network}-${address}.mnemonic`);

/**
 * Makes the key directory with mode 700, and closes one that others could
 * read. A symbolic link in its place is refused: closing what it leads to
 * would change a directory that is somebody else's business.
 */
export function prepareKeyDirectory(directory: string): Result<void> {
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const found = lstatSync(directory);
    if (found.isSymbolicLink()) return validationError("KEY_DIRECTORY_UNUSABLE", `the key directory ${directory} is a symbolic link, so nothing was written or changed; name the key's file with --out <path>`);
    if ((found.mode & 0o077) !== 0) chmodSync(directory, 0o700);
    return ok(undefined);
  } catch (error) {
    return validationError("KEY_DIRECTORY_UNUSABLE", `cannot prepare the key directory ${directory}: ${causeOf(error).message}`);
  }
}

/** The nearest directory at or above `start` holding a `.git` (a directory, or a file in a linked work tree). */
function workTreeOf(start: string): string | undefined {
  for (let directory = resolve(start); ; directory = dirname(directory)) {
    if (existsSync(join(directory, ".git"))) return directory;
    if (dirname(directory) === directory) return undefined;
  }
}

/**
 * The git work tree `file` could be committed to, or undefined when it is in
 * none or git ignores it there. Where git cannot be asked (it is not
 * installed, or refuses the repository), the answer is the work tree: a
 * warning too many costs less than a key too public.
 */
export function committableIn(file: string): string | undefined {
  const root = workTreeOf(dirname(file));
  if (root === undefined) return undefined;
  try {
    // `core.fsmonitor` names a program git would run, and this may be somebody else's checkout.
    execFileSync("git", ["-c", "core.fsmonitor=false", "-C", dirname(file), "check-ignore", "--quiet", "--", file], { stdio: "ignore" });
    return undefined;
  } catch {
    return root;
  }
}

/** What a person is told about a key file git could pick up, or undefined when there is nothing to say. */
export function commitWarning(file: string): string | undefined {
  const root = committableIn(file);
  if (root === undefined) return undefined;
  return `Warning: ${file} is inside the git work tree ${root}, which does not ignore it, so a commit could publish this key. Move the file out, or add ${relative(root, file)} to ${join(root, ".gitignore")} before you commit.`;
}
