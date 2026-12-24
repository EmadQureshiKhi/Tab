/**
 * The database connection and the migration runner.
 *
 * Migrations are the files `sql/NNNN_name.sql`, applied in order, each once,
 * inside one transaction under an advisory lock, and recorded in
 * `indexer.migration`, so several replicas starting at once apply each file
 * exactly once and a failed file leaves nothing half applied.
 *
 * `bigint` columns (heights, sequence numbers, times) are read as numbers,
 * because every one stays at or below 2^53 - 1; `numeric` columns (amounts)
 * are read as decimal strings and never pass through a double.
 */

import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

export type Sql = postgres.Sql;
export type Tx = postgres.TransactionSql;
/** Either a pool or a transaction: what a query helper runs on. */
export type Db = Sql | Tx;

const SQL_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "sql");
/** Any fixed number; the lock serialises schema changes across replicas. */
const MIGRATION_LOCK = 4_402_001;

export interface OpenOptions {
  readonly max?: number;
  readonly connectTimeoutSeconds?: number;
  /** The server stops any statement that runs longer. */
  readonly statementTimeoutMs?: number;
  /** Closes a connection unused for this long. Default: kept open. */
  readonly idleSeconds?: number;
  /** Told each statement as it is sent: how the tests see which queries a route runs. */
  readonly onStatement?: (text: string) => void;
}

/** Opens a pool without connecting. */
export function openDatabase(url: string, options: OpenOptions = {}): Sql {
  return postgres(url, {
    max: options.max ?? 6,
    connect_timeout: options.connectTimeoutSeconds ?? 10,
    ...(options.idleSeconds === undefined ? {} : { idle_timeout: options.idleSeconds }),
    ...(options.statementTimeoutMs === undefined ? {} : { connection: { statement_timeout: options.statementTimeoutMs } }),
    onnotice: () => {},
    ...(options.onStatement === undefined ? {} : { debug: (_connection: number, text: string) => options.onStatement?.(text) }),
    types: {
      bigint: {
        to: 20,
        from: [20],
        serialize: (value: number | bigint | string) => String(value),
        parse: (value: string) => {
          const parsed = Number(value);
          if (!Number.isSafeInteger(parsed)) throw new Error(`a bigint column holds ${value}, above 2^53 - 1`);
          return parsed;
        },
      },
    },
  });
}

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly path: string;
}

/** The migration files, in order. */
export async function migrations(dir: string = SQL_DIR): Promise<readonly Migration[]> {
  const found: Migration[] = [];
  for (const file of (await readdir(dir)).sort()) {
    const match = /^(\d{4})_([a-z0-9_]+)\.sql$/.exec(file);
    if (match === null) continue;
    found.push({ version: Number(match[1]), name: match[2] ?? file, path: join(dir, file) });
  }
  for (let i = 0; i < found.length; i += 1) {
    if (found[i]?.version !== i + 1) throw new Error(`migrations must be numbered from 0001 without gaps; ${found[i]?.path} is out of order`);
  }
  return found;
}

/** Applies every migration not yet applied. Returns the versions it applied. */
export async function migrate(sql: Sql, dir: string = SQL_DIR): Promise<readonly number[]> {
  const files = await migrations(dir);
  const applied: number[] = [];
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK})`;
    await tx`CREATE SCHEMA IF NOT EXISTS indexer`;
    await tx`CREATE TABLE IF NOT EXISTS indexer.migration (
      version integer PRIMARY KEY,
      name text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`;
    const done = new Set((await tx<{ version: number }[]>`SELECT version FROM indexer.migration`).map((row) => row.version));
    for (const file of files) {
      if (done.has(file.version)) continue;
      // A tracked file of this repository with no interpolation.
      await tx.unsafe(await readFile(file.path, "utf8"));
      await tx`INSERT INTO indexer.migration (version, name) VALUES (${file.version}, ${file.name})`;
      applied.push(file.version);
    }
  });
  return applied;
}

/** The highest applied migration, or 0. */
export async function schemaVersion(sql: Db): Promise<number> {
  const exists = await sql<{ present: boolean }[]>`SELECT to_regclass('indexer.migration') IS NOT NULL AS present`;
  if (exists[0]?.present !== true) return 0;
  const rows = await sql<{ version: number | null }[]>`SELECT max(version) AS version FROM indexer.migration`;
  return rows[0]?.version ?? 0;
}
