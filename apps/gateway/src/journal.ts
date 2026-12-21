/**
 * The unbilled calls on disk, so a gateway that dies between serving a call
 * and recording it still bills the call when it starts again.
 *
 * The queue holds a served call for one flush interval (10 seconds by default),
 * or up to a minute longer when a daily fee budget is set and a quarter of it
 * is spent (`holdFor` in assemble.ts). Every time the queue changes, the whole
 * of it is written to this process's own file under the data directory: it is
 * small (a batch or two), so one short write
 * is simpler than a log to compact, and a torn write leaves the last good file
 * in place (written aside, then renamed).
 *
 * At start the gateway takes over the files earlier processes left. Taking one
 * over twice, or while the old process is still flushing it during a
 * deployment, cannot bill a call twice: the book records each nonce once.
 * A claim is good for five minutes, so an older call is dropped and reported
 * by the queue, as any claim that waited too long is.
 *
 * Writes never hold up an answer, and a failed one is reported and tried again
 * at the next change: the copy in memory is still what the next flush records.
 */

import { mkdirSync } from "node:fs";
import { readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { DeliveryTerms } from "./queue.js";

const PREFIX = "unbilled-";
const SUFFIX = ".json";

export interface DeliveryJournal {
  /** The unbilled calls earlier processes left, oldest first. */
  readonly found: readonly DeliveryTerms[];
  /** Writes `items` as everything now unbilled; returns at once. */
  save(items: readonly DeliveryTerms[]): void;
  /** Removes the files `found` came from, once this process's own file holds what they held. */
  adopted(): Promise<void>;
  /** Resolves when nothing is waiting to be written. */
  settled(): Promise<void>;
  /** Waits for the last write, and removes this process's file when nothing is left unbilled. */
  close(): Promise<void>;
}

export interface JournalOptions {
  /** Names this process's file; unique per process. */
  readonly id?: string;
  readonly onError?: (stage: "read" | "write", error: unknown) => void;
}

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

/** Reads one delivery back, or throws when any field is not what {@link toFile} writes. */
function fromFile(raw: unknown): DeliveryTerms {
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
    issuedAt: whole("issued_at"),
    nonce: whole("nonce"),
    signature: new Uint8Array(Buffer.from(text("signature"), "base64")),
    ...(value["delegate_pubkey"] === undefined ? {} : { delegatePubkey: new Uint8Array(Buffer.from(text("delegate_pubkey"), "base64")) }),
    ...(value["request_hash"] === undefined ? {} : { requestHash: hexBytes(text("request_hash")) }),
  };
}

/** 32 bytes from 64 lowercase hex digits, or a throw. */
function hexBytes(hex: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error("request_hash is not 64 hex digits");
  return new Uint8Array(Buffer.from(hex, "hex"));
}

/** Opens the journal under `dataDir` and reads what earlier processes left. A file that cannot be read is reported and left in place. */
export async function openDeliveryJournal(dataDir: string, options: JournalOptions = {}): Promise<DeliveryJournal> {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const report = options.onError ?? (() => undefined);
  const own = join(dataDir, `${PREFIX}${options.id ?? `${Date.now()}-${process.pid}`}${SUFFIX}`);

  const found: DeliveryTerms[] = [];
  const sources: string[] = [];
  const names = (await readdir(dataDir)).filter((name) => name.startsWith(PREFIX) && name.endsWith(SUFFIX)).sort();
  for (const name of names) {
    const path = join(dataDir, name);
    if (path === own) continue;
    try {
      const parsed = JSON.parse(await readFile(path, "utf8")) as { items?: unknown };
      if (!Array.isArray(parsed.items)) throw new Error("it holds no list of items");
      found.push(...parsed.items.map(fromFile));
      sources.push(path);
    } catch (error) {
      report("read", error);
    }
  }
  found.sort((a, b) => (a.nonce < b.nonce ? -1 : a.nonce > b.nonce ? 1 : 0));

  let waiting: readonly DeliveryTerms[] | undefined;
  let writing: Promise<void> | undefined;
  let empty = true;
  const write = async (): Promise<void> => {
    while (waiting !== undefined) {
      const items = waiting;
      waiting = undefined;
      try {
        await writeFile(`${own}.tmp`, JSON.stringify({ items: items.map(toFile) }), { encoding: "utf8", mode: 0o600 });
        await rename(`${own}.tmp`, own);
        empty = items.length === 0;
      } catch (error) {
        report("write", error);
      }
    }
    writing = undefined;
  };
  const settled = async (): Promise<void> => {
    while (writing !== undefined) await writing;
  };

  return {
    found,
    save(items) {
      waiting = [...items];
      writing ??= write();
    },
    async adopted() {
      await settled();
      for (const path of sources.splice(0)) await rm(path, { force: true }).catch((error: unknown) => report("write", error));
    },
    settled,
    async close() {
      await settled();
      if (empty) await rm(own, { force: true }).catch((error: unknown) => report("write", error));
    },
  };
}
