/**
 * The record of one round being created, and where it is kept.
 *
 * Creating a round takes two transactions, and a process can die at any point
 * of either. What makes a restart safe is what was on disk before each step:
 * the whole plan before the first transaction (so a restart asks for the same
 * round, never a similar one), each transaction's hash and account sequence
 * before it is broadcast (so a restart can look for it, and send it again only
 * where at most one of the two can land), and the tree before it is sealed (so
 * the lines behind a sealed root can never be lost).
 *
 * `fileRoundStore` keeps the record as one JSON file, replaced atomically. A
 * project that keeps its state in a database implements `RoundStore` over it.
 */

import { link, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";

import { causeOf, isMeAddress, ok, type Result } from "@tabai/shared";

import { fail, validationError } from "../errors.js";
import type { SkipReason } from "./standing.js";

export const ROUND_RECORD_VERSION = "tab-on-me/round-record/v1";

/** One broadcast, recorded before it was made. */
export interface RoundAttempt {
  /** 64 upper-case hexadecimal digits. */
  readonly hash: string;
  /** The account sequence it was signed at; the chain takes one transaction per sequence. */
  readonly sequence: number;
  readonly at: string;
  /** `replaced`: another transaction took its sequence, so it can never land. Absent while unknown. */
  outcome?: "landed" | "failed" | "replaced";
}

/** What was asked for, fixed once and never recomputed. Amounts are base units as decimal text. */
export interface RoundTermsRecord {
  readonly title: string;
  readonly purpose: string;
  readonly region: string;
  readonly min_kyc: number;
  readonly denom: string;
  readonly pool: string;
  readonly approvers: readonly string[];
  readonly quorum: number;
  /** Unix seconds. */
  readonly approve_by: number;
  readonly pay_by: number;
  readonly refund_to: string;
}

export interface RoundPayeeRecord {
  readonly line: number;
  readonly address: string;
  readonly did: string;
  readonly amount: string;
  readonly note: string;
}

export interface RoundLeftOut {
  readonly line: number;
  readonly address: string;
  readonly amount: string;
  readonly reason: SkipReason;
}

export interface RoundRecord {
  readonly v: typeof ROUND_RECORD_VERSION;
  readonly chain_id: string;
  /** The tab-rounds contract. */
  readonly contract: string;
  readonly creator: string;
  readonly created_at: string;
  readonly terms: RoundTermsRecord;
  /** SHA-256 of the payout list as it was read. */
  readonly records_hash: string;
  /** The tree's lines, in order. */
  readonly payees: readonly RoundPayeeRecord[];
  readonly left_out: readonly RoundLeftOut[];
  readonly create: {
    attempts: RoundAttempt[];
    /** The last round there was before the first attempt; this one, if it landed, comes after it. */
    after_round?: number;
  };
  round_id?: number;
  seal?: {
    attempts: RoundAttempt[];
    readonly split_version: number;
    readonly tree_version: number;
    readonly root: string;
    /** Where the tree was written before sealing. */
    readonly tree: string;
    done?: boolean;
  };
}

/** Where a round's record and tree are kept. Every method answers; none throws. */
export interface RoundStore {
  /** Keeps a second process off this record until the returned function is called. */
  lock(): Promise<Result<() => Promise<void>>>;
  /** The record, or `undefined` before the first save. */
  load(): Promise<Result<RoundRecord | undefined>>;
  /** Replaces the record; must be durable before it answers. */
  save(record: RoundRecord): Promise<Result<void>>;
  /** Keeps a tree under `name`, durably, and answers where. The same name always comes with the same text. */
  saveTree(name: string, text: string): Promise<Result<string>>;
}

const HASH = /^[0-9A-F]{64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const UINT = /^[0-9]{1,39}$/;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string";
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isAttempts = (value: unknown): boolean =>
  Array.isArray(value) && value.every((item: unknown) => isObject(item) && isText(item["hash"]) && HASH.test(item["hash"]) && isCount(item["sequence"]));

/** Checks a record read back from disk, so a damaged file is refused rather than acted on. */
export function readRoundRecord(value: unknown): Result<RoundRecord> {
  const bad = (what: string): Result<never> => validationError("ROUND_RECORD_INVALID", `this is not a round record this version can continue from: ${what}`);
  if (!isObject(value)) return bad("it is not an object");
  if (value["v"] !== ROUND_RECORD_VERSION) return bad(`its version is ${String(value["v"])}, not ${ROUND_RECORD_VERSION}`);
  if (!isText(value["chain_id"]) || !isMeAddress(value["contract"]) || !isMeAddress(value["creator"])) return bad("the chain, contract or creator is missing");
  if (!isText(value["records_hash"]) || !HEX64.test(value["records_hash"])) return bad("the hash of the payout list is missing");
  const terms = value["terms"];
  if (
    !isObject(terms) ||
    ![terms["title"], terms["purpose"], terms["region"], terms["denom"], terms["refund_to"]].every(isText) ||
    !isText(terms["pool"]) ||
    !UINT.test(terms["pool"]) ||
    ![terms["min_kyc"], terms["quorum"], terms["approve_by"], terms["pay_by"]].every(isCount) ||
    !Array.isArray(terms["approvers"]) ||
    !terms["approvers"].every((address: unknown) => isMeAddress(address))
  ) {
    return bad("the round's terms are incomplete");
  }
  const lines = (list: unknown): list is Record<string, unknown>[] =>
    Array.isArray(list) && list.every((item: unknown) => isObject(item) && isCount(item["line"]) && isMeAddress(item["address"]) && isText(item["amount"]) && UINT.test(item["amount"]));
  const payees = value["payees"];
  if (!lines(payees) || payees.length === 0 || !payees.every((payee) => isText(payee["did"]) && isText(payee["note"]))) return bad("the payees are incomplete");
  if (!lines(value["left_out"])) return bad("the list of people left out is incomplete");
  const create = value["create"];
  if (!isObject(create) || !isAttempts(create["attempts"])) return bad("the transactions of the create step are incomplete");
  if (value["round_id"] !== undefined && !isCount(value["round_id"])) return bad("the round's number is not one");
  const seal = value["seal"];
  if (seal !== undefined && (!isObject(seal) || !isAttempts(seal["attempts"]) || !isCount(seal["split_version"]) || !isText(seal["root"]) || !isText(seal["tree"]))) {
    return bad("the seal step is incomplete");
  }
  return ok(value as unknown as RoundRecord);
}

// ---------------------------------------------------------------- one JSON file

const codeOf = (error: unknown): string => (error as { code?: string } | null)?.code ?? "";

async function syncDirectory(directory: string): Promise<void> {
  // A rename is durable once its directory is; some file systems refuse to open one, and then there is nothing to do.
  try {
    const handle = await open(directory, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Best effort by design: see above.
  }
}

async function writeDurably(path: string, text: string): Promise<void> {
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(text, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, path);
  await syncDirectory(dirname(path));
}

/** Whether the process that wrote a lock still runs on this machine; an unreadable or foreign lock counts as held. */
function lockIsStale(text: string): boolean {
  let held: { pid?: unknown; host?: unknown };
  try {
    held = JSON.parse(text) as typeof held;
  } catch {
    return false;
  }
  if (held === null || typeof held !== "object" || typeof held.pid !== "number" || held.host !== hostname()) return false;
  if (held.pid === process.pid) return false;
  try {
    process.kill(held.pid, 0);
    return false;
  } catch (error) {
    return codeOf(error) === "ESRCH";
  }
}

/**
 * Keeps the record in the JSON file at `path`, and each tree beside it. The
 * record holds names of payees and what each is paid for, so the file is mode
 * 600.
 */
export function fileRoundStore(path: string): RoundStore & { readonly path: string } {
  const file = resolve(path);
  const lockFile = `${file}.lock`;
  const unusable = (what: string, error: unknown): Result<never> => fail("UNAVAILABLE", "ROUND_RECORD_UNAVAILABLE", `${what}: ${causeOf(error).message}`);
  return {
    path: file,
    async lock() {
      const mine = JSON.stringify({ pid: process.pid, host: hostname(), token: randomUUID() });
      const release = async (): Promise<void> => {
        const held = await readFile(lockFile, "utf8").catch(() => undefined);
        if (held === mine) await rm(lockFile, { force: true });
      };
      try {
        await mkdir(dirname(file), { recursive: true });
        for (let attempt = 0; attempt < 3; attempt += 1) {
          // Written whole under another name and linked into place, so a lock is never seen half written.
          const candidate = `${lockFile}.${randomUUID()}`;
          const handle = await open(candidate, "wx", 0o600);
          await handle.writeFile(mine, "utf8");
          await handle.close();
          try {
            await link(candidate, lockFile);
            return ok(release);
          } catch (error) {
            if (codeOf(error) !== "EEXIST") throw error;
          } finally {
            await rm(candidate, { force: true });
          }
          const held = await readFile(lockFile, "utf8").catch(() => undefined);
          if (held === undefined) continue;
          if (!lockIsStale(held)) {
            return fail("CONFLICT", "ROUND_RECORD_IN_USE", `another process is working on this round (${lockFile}); wait for it to finish. If none is, remove that file and run this again`);
          }
          // Whoever held it is gone. Move it aside, and check that what moved is what was read: another process may have replaced it.
          const aside = `${lockFile}.${randomUUID()}`;
          await rename(lockFile, aside).catch((error: unknown) => {
            if (codeOf(error) !== "ENOENT") throw error;
          });
          const moved = await readFile(aside, "utf8").catch(() => undefined);
          if (moved !== undefined && moved !== held) await link(aside, lockFile).catch(() => undefined);
          await rm(aside, { force: true });
        }
        return fail("CONFLICT", "ROUND_RECORD_IN_USE", `another process keeps taking ${lockFile}; run this again once it is done`);
      } catch (error) {
        return unusable(`cannot lock ${file}`, error);
      }
    },
    async load() {
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch (error) {
        return codeOf(error) === "ENOENT" ? ok(undefined) : unusable(`cannot read ${file}`, error);
      }
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        return validationError("ROUND_RECORD_INVALID", `${file} is not JSON, so it is not a round record this can continue from`);
      }
      const read = readRoundRecord(value);
      return read.ok ? read : validationError(read.error.code, `${file}: ${read.error.message}`);
    },
    async save(record) {
      try {
        await mkdir(dirname(file), { recursive: true });
        await writeDurably(file, `${JSON.stringify(record, null, 2)}\n`);
        return ok(undefined);
      } catch (error) {
        return unusable(`cannot write ${file}`, error);
      }
    },
    async saveTree(name, text) {
      const target = join(dirname(file), basename(name));
      try {
        const there = await readFile(target, "utf8").catch((error: unknown) => {
          if (codeOf(error) === "ENOENT") return undefined;
          throw error;
        });
        if (there === text) return ok(target);
        if (there !== undefined) return fail("CONFLICT", "TREE_FILE_DIFFERS", `${target} already exists and holds something else; move it away and run this again`);
        await writeDurably(target, text);
        return ok(target);
      } catch (error) {
        return unusable(`cannot write ${target}`, error);
      }
    },
  };
}
