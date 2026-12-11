/**
 * The Postgres the tests run against: `TAB_TEST_DATABASE_URL`, normally the
 * project's own Postgres on 44050 (`postgres://tab:tab@127.0.0.1:44050/tab_test`),
 * never a shared system default.
 *
 * Unset, every database test is skipped with a message saying how to run
 * them. Set, the database must answer: a named database that is down is a
 * failure, not a skip. Turbo keys the test cache on this variable, so a
 * skipped run and a real one never share a cache entry.
 *
 * Each test starts from an empty `indexer` schema, so the tests run one at a
 * time (`--test-concurrency=1`).
 */

import { migrate, openDatabase, type Sql } from "../src/db.js";
import { PROJECTION_TABLES } from "../src/project.js";

const configured = process.env.TAB_TEST_DATABASE_URL?.trim();
export const TEST_DATABASE_URL = configured === undefined || configured === "" ? undefined : configured;

let probed: Promise<string | false> | undefined;

/** `false` when the database tests run, or the reason they are skipped. Throws when the named database does not answer. */
export function postgresSkip(): Promise<string | false> {
  probed ??= (async () => {
    if (TEST_DATABASE_URL === undefined) {
      return "TAB_TEST_DATABASE_URL is not set; start Postgres on 44050 (docker compose up -d db, then create database tab_test) and set it to postgres://tab:tab@127.0.0.1:44050/tab_test";
    }
    const sql = openDatabase(TEST_DATABASE_URL, { max: 1, connectTimeoutSeconds: 3 });
    try {
      await sql`SELECT 1`;
      return false;
    } catch (error) {
      throw new Error(`TAB_TEST_DATABASE_URL is set but the database does not answer: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      await sql.end({ timeout: 1 });
    }
  })();
  return probed;
}

/** A pool over an empty, migrated schema. */
export async function freshDatabase(): Promise<Sql> {
  if (TEST_DATABASE_URL === undefined) throw new Error("TAB_TEST_DATABASE_URL is not set");
  const sql = openDatabase(TEST_DATABASE_URL, { max: 4 });
  await sql`DROP SCHEMA IF EXISTS indexer CASCADE`;
  await migrate(sql);
  return sql;
}

/** Every projection's rows, sorted, as text: what two folds are compared by. */
export async function dumpProjections(sql: Sql): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const table of PROJECTION_TABLES) {
    const rows = await sql.unsafe(`SELECT row_to_json(t)::text AS row FROM indexer.${table} t`);
    out[table] = rows.map((row) => String(row["row"])).sort();
  }
  return out;
}
