/**
 * The served calls the book has not recorded yet, on disk.
 *
 * ## The guarantee
 *
 * Once a caller has the result of a call on credit, that call is on disk: the
 * gateway holds the answer back until it is. A gateway that dies at any moment
 * after that queues the call again when it starts on the same data directory,
 * and the book records it once however often it is sent, because it takes each
 * nonce of an agent and a service once. So a call the caller has the result of
 * is billed exactly once, as long as a gateway is back before its claim is five
 * minutes old; an older call is dropped and reported by the queue, as any claim
 * that waited too long is.
 *
 * A gateway that dies before the call is on disk has answered nothing and bills
 * nothing. Between the two is one moment no order of steps removes: the call is
 * on disk and the process dies before the answer has left. That call was
 * delivered and is billed, though its caller never saw the result, exactly as
 * when a caller's connection drops while it waits.
 *
 * When a call cannot be written, its caller gets an error instead of the result
 * and is charged nothing, and the gateway takes no calls on credit for a few
 * seconds ({@link DeliveryJournal.working}).
 *
 * ## The files
 *
 * A file is written once, never added to or renamed: the calls it holds are
 * written, synced and closed, and it is removed when none of them is waiting to
 * be recorded any more. One write runs at a time, and every call that arrives
 * meanwhile goes into the next one together, so a call waits for two writes at
 * most and a busy gateway writes no more often than a quiet one.
 *
 * That holds on a local disk and on a mounted Cloud Storage bucket, which is
 * where the hosted gateways keep theirs. There, by its documentation, a new
 * object is stored when the file is *closed* (a sync alone does not store it),
 * a rename is not promised to be atomic, one name takes one write a second, and
 * each file open for writing costs tens of megabytes of memory. So the close is
 * part of the write and its error counts, nothing is renamed, no name is
 * written twice, and one file is open at a time.
 *
 * ## Taking over
 *
 * At start the gateway takes over the files earlier processes left and removes
 * each once its calls are recorded, so there is no moment at which they are on
 * no disk. A process still running beside it, as during a deployment, may send
 * the same calls too, which the nonces make harmless; what it adds from then on
 * is under names of its own, for it to record and remove.
 *
 * The files are read as input, not as our own words: a call is taken back only
 * when it is one the server could have written. One that is not is set aside,
 * exactly as it was, in `set-aside-<name of its file>` and reported, and the
 * calls beside it are billed. A file whose calls are all like that is reported
 * and left as it is.
 *
 * A file that is not JSON, and is not a second later either, is taken for one
 * whose write never ended, so nobody has a result from it. A process killed
 * inside the write leaves the file empty, or as long as it was to be and all
 * zeros, or part of what was written, even with bytes of some other, deleted
 * file behind it. It is removed, after a copy is set aside when there is
 * anything in it. Were a process beside this one still at that write, it would
 * bill those calls all the same, only without a file until then.
 */

import { mkdirSync } from "node:fs";
import * as nodeFiles from "node:fs/promises";
import { join } from "node:path";

import { causeOf } from "@tabai/shared";
import { MAX_CLAIM_NUMBER } from "@trytabai/sdk";

import type { DeliveryTerms } from "./queue.js";

const PREFIX = "unbilled-";
/** Not read at a start, so what was set aside is reported once. */
const SET_ASIDE = "set-aside-";
const SUFFIX = ".json";

/** How long after a failed write the gateway takes no calls on credit. */
export const JOURNAL_RETRY_MS = 15_000;
/** A write that has been going for longer than this counts as failing, so no more calls join the wait. */
export const SLOW_WRITE_MS = 5_000;
/** How long a file that is not JSON yet has to become it: its writer may be a process running beside this one. */
const SECOND_LOOK_MS = 1_000;
/** The server takes a claim dated up to a minute ahead of the chain; the rest is for a clock of this machine that is off. */
const MAX_AHEAD_SECS = 60 * 60;

export interface DeliveryJournal {
  /** The unbilled calls earlier processes left, each once, oldest first. */
  readonly found: readonly DeliveryTerms[];
  /** Resolves once the call is on disk. Rejects when it could not be written: then it is not on disk. */
  keep(item: DeliveryTerms): Promise<void>;
  /** These calls need no billing any more, so a file that holds nothing else is removed. Returns at once. */
  forget(items: readonly DeliveryTerms[]): void;
  /** False while calls cannot be written: a write failed in the last {@link JOURNAL_RETRY_MS}, or one is stuck. */
  working(): boolean;
  /** Resolves when nothing is being written or removed. */
  settled(): Promise<void>;
}

/** The file calls the journal makes. */
export type JournalFiles = Pick<typeof nodeFiles, "open" | "readdir" | "readFile" | "rm">;

export interface JournalOptions {
  /** Names this process's files; unique per process. */
  readonly id?: string;
  readonly onError?: (stage: "read" | "write" | "remove", error: unknown) => void;
  readonly now?: () => number;
  /** For tests: node's own by default. */
  readonly files?: JournalFiles;
}

/** One file, and which of the calls in it are still unbilled. */
interface Segment {
  readonly path: string;
  readonly unbilled: Set<string>;
}

/** What makes a call one call: the book takes each nonce of an agent and a service once. */
const keyOf = (item: DeliveryTerms): string => `${item.agent} ${item.serviceId} ${item.nonce.toString(10)}`;

/** A delivery as the file holds it: big numbers as decimal text, bytes as base64. */
const toFile = (item: DeliveryTerms) => ({
  agent: item.agent,
  did: item.did,
  service_id: item.serviceId,
  denom: item.denom,
  tool: item.tool,
  units: item.units,
  unit_price: item.unitPrice.toString(10),
  amount: item.amount.toString(10),
  issued_at: item.issuedAt.toString(10),
  nonce: item.nonce.toString(10),
  signature: Buffer.from(item.signature).toString("base64"),
  ...(item.delegatePubkey === undefined ? {} : { delegate_pubkey: Buffer.from(item.delegatePubkey).toString("base64") }),
  ...(item.requestHash === undefined ? {} : { request_hash: Buffer.from(item.requestHash).toString("hex") }),
});

/** Reads one delivery back, or throws when any field is not what the server takes and {@link toFile} writes. */
function fromFile(raw: unknown, nowSeconds: number): DeliveryTerms {
  if (typeof raw !== "object" || raw === null) throw new Error("it is not a call");
  const value = raw as Record<string, unknown>;
  const text = (name: string): string => {
    const found = value[name];
    if (typeof found !== "string" || found === "") throw new Error(`${name} is missing`);
    return found;
  };
  const whole = (name: string): bigint => {
    const found = text(name);
    if (!/^[0-9]+$/.test(found)) throw new Error(`${name} is not a whole number`);
    return BigInt(found);
  };
  /** A number of the claim, in the bound `readClaim` holds it to: a larger one cannot be sent to the book. */
  const claimed = (name: string): bigint => {
    const found = whole(name);
    if (found > MAX_CLAIM_NUMBER) throw new Error(`${name} is above 2^53 - 1`);
    return found;
  };
  const bytes = (name: string, length: number): Uint8Array => {
    const found = new Uint8Array(Buffer.from(text(name), "base64"));
    if (found.length !== length) throw new Error(`${name} is not ${length} bytes`);
    return found;
  };
  const issuedAt = claimed("issued_at");
  if (issuedAt > BigInt(nowSeconds + MAX_AHEAD_SECS)) throw new Error("issued_at is in the future");
  const units = value["units"];
  if (typeof units !== "number" || !Number.isSafeInteger(units) || units < 1) throw new Error("units is not a whole number");
  return {
    agent: text("agent"),
    did: text("did"),
    serviceId: text("service_id"),
    denom: text("denom"),
    tool: text("tool"),
    units,
    unitPrice: whole("unit_price"),
    amount: whole("amount"),
    issuedAt,
    nonce: claimed("nonce"),
    signature: bytes("signature", 64),
    ...(value["delegate_pubkey"] === undefined ? {} : { delegatePubkey: bytes("delegate_pubkey", 33) }),
    ...(value["request_hash"] === undefined ? {} : { requestHash: hexBytes(text("request_hash")) }),
  };
}

/** 32 bytes from 64 lowercase hex digits, or a throw. */
function hexBytes(hex: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error("request_hash is not 64 hex digits");
  return new Uint8Array(Buffer.from(hex, "hex"));
}

/** What a file holds, or `undefined` when it is not JSON. */
function parse(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return undefined;
  }
}

/** Answers of a file system that cannot sync a directory and has no need to. */
const NO_DIRECTORY_SYNC = new Set(["EINVAL", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"]);

/** Opens the journal under `dataDir` and reads what earlier processes left. */
export async function openDeliveryJournal(dataDir: string, options: JournalOptions = {}): Promise<DeliveryJournal> {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const files = options.files ?? nodeFiles;
  const now = options.now ?? Date.now;
  const report = options.onError ?? (() => undefined);
  const own = `${PREFIX}${options.id ?? `${Date.now()}-${process.pid}`}`;

  /** The files that hold each unbilled call: usually one. */
  const holders = new Map<string, Segment[]>();
  const hold = (path: string, items: readonly DeliveryTerms[]): void => {
    const segment: Segment = { path, unbilled: new Set(items.map(keyOf)) };
    for (const key of segment.unbilled) holders.set(key, [...(holders.get(key) ?? []), segment]);
  };

  /** Files with nothing left to bill. One that cannot be removed is tried again with the next. */
  const spent = new Set<string>();
  let removing: Promise<void> = Promise.resolve();
  const removeSpent = (): void => {
    removing = removing.then(async () => {
      for (const path of [...spent]) {
        try {
          await files.rm(path, { force: true });
          spent.delete(path);
        } catch (error) {
          report("remove", error);
        }
      }
    });
  };

  /** Makes the names in the directory durable too; without it a power cut could lose a file that was itself synced. */
  const syncDirectory = async (): Promise<void> => {
    try {
      const directory = await files.open(dataDir, "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } catch (error) {
      if (!NO_DIRECTORY_SYNC.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  };

  const write = async (path: string, data: string | Uint8Array, flags: "wx" | "w"): Promise<void> => {
    const file = await files.open(path, flags, 0o600);
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    await syncDirectory();
  };

  /** Puts what cannot be read of a file where a person can find it, and reports it. False when that failed: the file is then the only place it is. */
  const setAside = async (name: string, data: string | Uint8Array, problem: string): Promise<boolean> => {
    const aside = `${SET_ASIDE}${name}`;
    try {
      // A start that ended half way through this left the same there, so it is written over.
      await write(join(dataDir, aside), data, "w");
    } catch (error) {
      report("read", new Error(problem));
      report("write", error);
      return false;
    }
    report("read", new Error(`${problem}; set aside in ${aside}`));
    return true;
  };

  const found: DeliveryTerms[] = [];
  const names = (await files.readdir(dataDir)).filter((name) => name.startsWith(PREFIX) && name.endsWith(SUFFIX)).sort();
  for (const name of names) {
    const path = join(dataDir, name);
    try {
      let bytes = await files.readFile(path);
      let parsed = parse(bytes);
      if (parsed === undefined) {
        await new Promise((resolve) => setTimeout(resolve, SECOND_LOOK_MS));
        bytes = await files.readFile(path);
        parsed = parse(bytes);
      }
      if (parsed === undefined) {
        if (bytes.every((byte) => byte === 0) || (await setAside(name, bytes, `${name} is not JSON`))) spent.add(path);
        continue;
      }
      const calls = (parsed as { items?: unknown } | null)?.items;
      if (!Array.isArray(calls)) throw new Error(`${name} holds no list of calls`);
      const items: DeliveryTerms[] = [];
      const bad: { readonly raw: unknown; readonly why: string }[] = [];
      for (const raw of calls) {
        try {
          items.push(fromFile(raw, Math.floor(now() / 1000)));
        } catch (error) {
          bad.push({ raw, why: causeOf(error).message });
        }
      }
      const why = [...new Set(bad.map((entry) => entry.why))].join(", ");
      if (items.length === 0 && bad.length > 0) throw new Error(`no call in ${name} can be read: ${why}`);
      found.push(...items.filter((item) => !holders.has(keyOf(item))));
      if (bad.length > 0 && !(await setAside(name, JSON.stringify({ items: bad.map((entry) => entry.raw) }), `${bad.length} of the ${calls.length} calls in ${name} cannot be read (${why})`))) continue;
      if (items.length === 0) spent.add(path);
      else hold(path, items);
    } catch (error) {
      report("read", error);
    }
  }
  found.sort((a, b) => (a.nonce < b.nonce ? -1 : a.nonce > b.nonce ? 1 : 0));
  if (spent.size > 0) removeSpent();

  interface Waiting {
    readonly item: DeliveryTerms;
    readonly done: () => void;
    readonly failed: (error: unknown) => void;
  }
  let waiting: Waiting[] = [];
  let writing: Promise<void> | undefined;
  let writeStartedAt: number | undefined;
  let failedAt = Number.NEGATIVE_INFINITY;
  let written = 0;
  const writeWaiting = async (): Promise<void> => {
    while (waiting.length > 0) {
      const batch = waiting;
      waiting = [];
      const items = batch.map((entry) => entry.item);
      const path = join(dataDir, `${own}-${++written}${SUFFIX}`);
      writeStartedAt = now();
      try {
        await write(path, JSON.stringify({ items: items.map(toFile) }), "wx");
        failedAt = Number.NEGATIVE_INFINITY;
        hold(path, items);
        for (const entry of batch) entry.done();
      } catch (error) {
        failedAt = now();
        report("write", error);
        // Part of it, or all of it, may be there, and these callers are told they are charged nothing.
        spent.add(path);
        removeSpent();
        for (const entry of batch) entry.failed(error);
      }
      writeStartedAt = undefined;
    }
    writing = undefined;
  };

  return {
    found,
    keep(item) {
      return new Promise<void>((done, failed) => {
        waiting.push({ item, done, failed });
        writing ??= writeWaiting();
      });
    },
    forget(items) {
      const before = spent.size;
      for (const key of items.map(keyOf)) {
        for (const segment of holders.get(key) ?? []) {
          segment.unbilled.delete(key);
          if (segment.unbilled.size === 0) spent.add(segment.path);
        }
        holders.delete(key);
      }
      if (spent.size > before) removeSpent();
    },
    working: () => now() - failedAt >= JOURNAL_RETRY_MS && (writeStartedAt === undefined || now() - writeStartedAt < SLOW_WRITE_MS),
    async settled() {
      while (writing !== undefined) await writing;
      await removing;
    },
  };
}
