/**
 * The durable prepay ledger: every offer this gateway made, every ref a
 * `tab_prepaid` payment was accepted for, and every ref that was served.
 *
 * `tab-book` stores nothing for a prepay `ref`, so single use is the gateway's
 * job, and it has to survive a restart: an in-memory set forgets on restart
 * and lets one payment buy a second call. The ledger is one append-only file
 * of JSON lines under the data directory, written with `fsync` before an
 * answer depends on it, and read back in full on open. No native dependency.
 *
 * A ref moves `offered` -> `paid` -> `served`:
 * - an agent that paid can repeat the same proof (same ref, same transaction)
 *   until a delivery succeeds, because the service failing is not the agent's
 *   fault; a ref is spent only once it is served;
 * - a second transaction for the same ref, or any proof for a served ref, is
 *   refused;
 * - two requests carrying the same proof at once are not both served: the
 *   second is refused while the first is in flight.
 */

import { mkdirSync } from "node:fs";
import { open, readFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";

import type { PrepayRefLedger } from "@trytabai/sdk";

/** An offer as the gateway made it in a 402. */
export interface OfferRecord {
  readonly ref: string;
  readonly serviceId: string;
  readonly tool: string;
  readonly denom: string;
  /** Base units, decimal. */
  readonly amount: string;
  readonly payTo: string;
  readonly network: string;
  readonly at: number;
  /** The agent the 402 was answered to: only its own signed claim can use the paid call. */
  readonly agent?: string;
}

type Line =
  | ({ readonly t: "offer" } & OfferRecord)
  | { readonly t: "paid"; readonly ref: string; readonly txHash: string; readonly at: number }
  | { readonly t: "served"; readonly ref: string; readonly at: number };

export interface PrepayLedger extends PrepayRefLedger {
  /** Records an offer durably. */
  issue(offer: OfferRecord): Promise<void>;
  offer(ref: string): OfferRecord | undefined;
  /** The ref was delivered on; it can never be used again. */
  served(ref: string): Promise<void>;
  /** The delivery failed; the same proof may be repeated. */
  release(ref: string): void;
  state(ref: string): "unknown" | "offered" | "paid" | "served";
  close(): Promise<void>;
}

export const LEDGER_FILE = "prepay-ledger.jsonl";

/** An offer nobody paid is forgotten after a day, 288 times the five minutes it is meant to stay open. */
export const UNPAID_OFFER_MS = 24 * 60 * 60_000;

/** Opens (creating if needed) the ledger under `dataDir`. Throws only if the directory or file cannot be opened. */
export async function openPrepayLedger(dataDir: string, now: () => number = Date.now): Promise<PrepayLedger> {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = join(dataDir, LEDGER_FILE);
  const offers = new Map<string, OfferRecord>();
  const paid = new Map<string, string>();
  const served = new Set<string>();
  const inFlight = new Set<string>();

  let text = "";
  try {
    text = await readFile(path, "utf8");
  } catch {
    text = "";
  }
  for (const raw of text.split("\n")) {
    if (raw.trim() === "") continue;
    let line: Line;
    try {
      line = JSON.parse(raw) as Line;
    } catch {
      // A torn last line from a crash mid-write: what it said was never acted on.
      continue;
    }
    if (line.t === "offer") offers.set(line.ref, { ref: line.ref, serviceId: line.serviceId, tool: line.tool, denom: line.denom, amount: line.amount, payTo: line.payTo, network: line.network, at: line.at, ...(line.agent === undefined ? {} : { agent: line.agent }) });
    else if (line.t === "paid") paid.set(line.ref, line.txHash);
    else if (line.t === "served") served.add(line.ref);
  }

  /** Forgets offers nobody paid in a day; a paid one is kept until it is served, however late. */
  const forget = (): void => {
    const oldest = now() - UNPAID_OFFER_MS;
    for (const [ref, offer] of offers) if (offer.at < oldest && !paid.has(ref)) offers.delete(ref);
  };
  forget();
  let forgottenAt = now();

  // The file starts with a line of its own and is closed once before anything depends on it: on a mounted
  // bucket a new or empty file is stored only when it is closed, whatever was synced, while a line added
  // to one that holds something is stored by the sync. And a torn last line is ended, or the next line
  // would be read as part of it.
  const opening = text === "" ? `${JSON.stringify({ t: "ledger" })}\n` : text.endsWith("\n") ? "" : "\n";
  if (opening !== "") {
    const first = await open(path, "a", 0o600);
    try {
      await first.appendFile(opening, "utf8");
      await first.sync();
    } finally {
      await first.close();
    }
  }
  const handle: FileHandle = await open(path, "a", 0o600);
  let writes: Promise<void> = Promise.resolve();
  const append = (line: Line): Promise<void> => {
    const run = writes.then(async () => {
      await handle.appendFile(`${JSON.stringify(line)}\n`, "utf8");
      await handle.sync();
    });
    writes = run.catch(() => undefined);
    return run;
  };

  return {
    async issue(offer) {
      if (now() - forgottenAt >= 60 * 60_000) {
        forgottenAt = now();
        forget();
      }
      await append({ t: "offer", ...offer });
      offers.set(offer.ref, offer);
    },
    offer: (ref) => offers.get(ref),
    async claim(ref, txHash) {
      if (served.has(ref) || inFlight.has(ref)) return false;
      const known = paid.get(ref);
      if (known !== undefined && known !== txHash) return false;
      inFlight.add(ref);
      if (known === undefined) {
        try {
          await append({ t: "paid", ref, txHash, at: now() });
        } catch (error) {
          inFlight.delete(ref);
          throw error;
        }
        paid.set(ref, txHash);
      }
      return true;
    },
    async served(ref) {
      await append({ t: "served", ref, at: now() });
      served.add(ref);
      inFlight.delete(ref);
    },
    release(ref) {
      inFlight.delete(ref);
    },
    state(ref) {
      if (served.has(ref)) return "served";
      if (paid.has(ref)) return "paid";
      return offers.has(ref) ? "offered" : "unknown";
    },
    async close() {
      await writes;
      await handle.close();
    },
  };
}
