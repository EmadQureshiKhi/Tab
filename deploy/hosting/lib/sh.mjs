/**
 * Process helpers for the hosting scripts: run a command, feed it stdin, and
 * never put a secret on a command line (secrets travel through stdin or a
 * request body only).
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const HOSTING = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const REPO = resolve(HOSTING, "..", "..");

/** Where the gcloud CLI lives on this machine, unless `GCLOUD` names another. */
const GCLOUD_DEFAULT = "/opt/homebrew/share/google-cloud-sdk/bin/gcloud";

export class CommandError extends Error {
  constructor(command, status, stderr) {
    super(`${command} failed (exit ${status}): ${stderr.trim().split("\n").slice(-6).join("\n")}`);
    this.name = "CommandError";
    this.status = status;
    this.stderr = stderr;
  }
}

/**
 * Runs `file args` and returns its stdout. `input` goes to stdin. With
 * `allowFail` a failure returns `null` instead of throwing. `label` replaces the
 * argument list in error messages when the arguments are long.
 */
export function run(file, args, options = {}) {
  const result = spawnSync(file, args, {
    cwd: options.cwd ?? REPO,
    env: { ...process.env, ...options.env },
    input: options.input,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", options.passStderr ? "inherit" : "pipe"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (options.allowFail) return null;
    throw new CommandError(options.label ?? `${file} ${args.slice(0, 4).join(" ")}`, result.status, result.stderr ?? "");
  }
  return result.stdout;
}

/** A gcloud runner bound to one named configuration and one project. */
export function gcloudFor(config) {
  const file = process.env.GCLOUD ?? GCLOUD_DEFAULT;
  if (!existsSync(file)) throw new Error(`gcloud not found at ${file}; set GCLOUD`);
  const env = { CLOUDSDK_ACTIVE_CONFIG_NAME: config.gcp.gcloudConfiguration, CLOUDSDK_CORE_DISABLE_PROMPTS: "1" };
  const withProject = (args) => [...args, `--project=${config.gcp.project}`];
  const gcloud = (args, options = {}) => run(file, withProject(args), { ...options, env: { ...env, ...options.env }, label: options.label ?? `gcloud ${args.slice(0, 4).join(" ")}` });
  gcloud.json = (args, options = {}) => {
    const out = gcloud([...args, "--format=json"], options);
    return out === null ? null : JSON.parse(out || "null");
  };
  /** An OAuth access token for REST calls, kept in memory only. */
  gcloud.token = () => run(file, ["auth", "print-access-token"], { env, label: "gcloud auth print-access-token" }).trim();
  return gcloud;
}

/** A JSON REST call to a Google API with the gcloud account's token. Bodies never reach a command line. */
export async function googleApi(gcloud, method, url, body) {
  const response = await fetch(url, {
    method,
    headers: { authorization: `Bearer ${gcloud.token()}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const parsed = text === "" ? null : JSON.parse(text);
  return { status: response.status, ok: response.ok, body: parsed };
}

/** What these scripts write themselves; a change to them never makes a build or upload differ from HEAD's purpose. */
export const OUTPUT_RECORDS = ["deploy/hosting/gcp.json", "deploy/hosting/vercel-projects.json"];

/**
 * The repository's git HEAD, the tracked files that differ from it (the
 * scripts' own output records aside), and the deploy records git does not
 * track yet (a `git archive` would leave them out).
 */
export function gitState() {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO, encoding: "utf8" }).trim();
  const changed = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: REPO, encoding: "utf8" })
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => line.slice(3))
    .filter((path) => !OUTPUT_RECORDS.includes(path));
  const untrackedRecords = execFileSync("git", ["status", "--porcelain", "--untracked-files=all", "--", "deploy/records"], { cwd: REPO, encoding: "utf8" })
    .split("\n")
    .filter((line) => line.startsWith("??"))
    .map((line) => line.slice(3));
  return { head, short: head.slice(0, 12), dirty: changed.length > 0, changed, untrackedRecords };
}

/** The main checkout's `keys/` (git-ignored, so absent from linked worktrees), unless `TAB_KEYS_DIR` names it. */
export function keysDir() {
  if (process.env.TAB_KEYS_DIR) return resolve(process.env.TAB_KEYS_DIR);
  const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: REPO, encoding: "utf8" }).trim();
  return join(dirname(common), "keys");
}

/** The deploy records folder, unless `TAB_RECORDS_DIR` names another (fixtures, dry runs). */
export const recordsDir = () => (process.env.TAB_RECORDS_DIR ? resolve(process.env.TAB_RECORDS_DIR) : join(REPO, "deploy", "records"));

export const log = (message) => process.stderr.write(`${message}\n`);
