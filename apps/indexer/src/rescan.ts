/**
 * Moves the indexer's cursor back so heights from `<height>` are read again,
 * then exits: `node dist/rescan.js --from <height>`.
 *
 * The hosted indexer runs this as the operator-only Cloud Run job
 * `tab-indexer-rescan` (`node deploy/hosting/rescan.mjs <height>`), for
 * example after a contract was added to its configuration whose events lie
 * below the cursor. It only rewinds: the next ticks read the range again, and
 * any difference from what was stored refolds the log (see `store.ts`). A
 * tick that was mid-batch when the cursor moved fails once with
 * `CursorMoved` and the next one starts from the new cursor.
 *
 * Without a valid height it changes nothing and exits 2, so running the job
 * bare is harmless. It never moves the cursor forward, and does nothing on a
 * stream that has never run. Reads `DATABASE_URL` and prints no part of it.
 */

import { fileURLToPath } from "node:url";

import { openDatabase, type Sql } from "./db.js";
import { DEFAULT_STREAM, readCursor, rewindCursor } from "./store.js";

/** The height `--from <height>` names, or why the arguments are refused. */
export function rescanHeight(argv: readonly string[]): { ok: true; height: number } | { ok: false; reason: string } {
  const index = argv.indexOf("--from");
  if (index < 0) return { ok: false, reason: "--from <height> is required" };
  const raw = argv[index + 1];
  if (raw === undefined || !/^\d+$/.test(raw)) return { ok: false, reason: "--from needs a whole block height" };
  const height = Number(raw);
  if (!Number.isSafeInteger(height) || height < 1) return { ok: false, reason: "--from needs a block height of at least 1" };
  return { ok: true, height };
}

export type RescanOutcome =
  | { readonly kind: "never-ran" }
  | { readonly kind: "unchanged"; readonly cursor: number }
  | { readonly kind: "rewound"; readonly before: number; readonly after: number };

/** Moves the cursor of `stream` back to `height - 1`, never forward. */
export async function rescanFrom(sql: Sql, height: number, stream: string = DEFAULT_STREAM): Promise<RescanOutcome> {
  const before = await readCursor(sql, stream);
  if (before === null) return { kind: "never-ran" };
  if (before < height) return { kind: "unchanged", cursor: before };
  await rewindCursor(sql, height, stream);
  const after = (await readCursor(sql, stream)) ?? before;
  return { kind: "rewound", before, after };
}

/** One line for each outcome, for the job's log. */
export function describe(outcome: RescanOutcome, height: number): string {
  switch (outcome.kind) {
    case "never-ran":
      return "indexer: the stream has not run yet, so there is nothing to read again; its first tick starts at its start height";
    case "unchanged":
      return `indexer: the cursor is at ${outcome.cursor}, below ${height}, so those heights are still to be read; nothing changed`;
    case "rewound":
      return `indexer: the cursor moved back from ${outcome.before} to ${outcome.after}; the next ticks read heights from ${height} again`;
  }
}

async function main(argv: readonly string[]): Promise<number> {
  const parsed = rescanHeight(argv);
  if (!parsed.ok) {
    console.error(`indexer: ${parsed.reason}; nothing changed`);
    return 2;
  }
  const url = process.env.DATABASE_URL?.trim();
  if (url === undefined || url === "") {
    console.error("indexer: DATABASE_URL is required");
    return 2;
  }
  const sql = openDatabase(url, { max: 1 });
  try {
    console.log(describe(await rescanFrom(sql, parsed.height), parsed.height));
    return 0;
  } catch (error) {
    console.error(`indexer: the rescan failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
