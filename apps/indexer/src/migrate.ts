/**
 * Applies the migrations and exits: `pnpm --filter @tabai/indexer db:apply`.
 * The service applies the same migrations on start; each runs once. Reads
 * `DATABASE_URL` and prints no part of it.
 */

import { migrate, openDatabase } from "./db.js";

const url = process.env.DATABASE_URL?.trim();
if (url === undefined || url === "") {
  console.error("indexer: DATABASE_URL is required");
  process.exitCode = 2;
} else {
  const sql = openDatabase(url, { max: 1 });
  try {
    const applied = await migrate(sql);
    console.log(applied.length === 0 ? "indexer: the schema is current" : `indexer: applied migrations ${applied.join(", ")}`);
  } catch (error) {
    console.error(`indexer: the migrations could not be applied: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 5 });
  }
}
