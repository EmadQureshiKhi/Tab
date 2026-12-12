/**
 * Reads the run records from the repository at request time (server only).
 * The deploy folder sits two levels above the app; the Next config traces it
 * into the server bundle.
 */

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { mergeRecords, recordsFromIndexer, recordsFromJson, recordsFromMarkdown, type RunRecord } from "./parse";

export async function readRunRecords(root: string = join(process.cwd(), "..", "..")): Promise<{ records: RunRecord[]; sources: string[] }> {
  const sources: string[] = [];
  const groups: RunRecord[][] = [];
  let names: string[] = [];
  try {
    names = (await readdir(join(root, "deploy", "records"))).filter((name) => name.endsWith(".json")).sort();
  } catch {
    names = [];
  }
  for (const name of names) {
    try {
      groups.push(recordsFromJson(name, JSON.parse(await readFile(join(root, "deploy", "records", name), "utf8")) as unknown));
      sources.push(`deploy/records/${name}`);
    } catch {
      // A file that does not parse is skipped; the page lists the sources it did read.
    }
  }
  // RUN_RECORDS.md last: it is generated from the same records, so it adds only hashes they lack.
  try {
    const markdown = await readFile(join(root, "RUN_RECORDS.md"), "utf8");
    groups.push(recordsFromMarkdown(markdown));
    sources.push("RUN_RECORDS.md");
  } catch {
    // Not written yet.
  }
  return { records: mergeRecords(groups), sources };
}

/** What the indexer said about run records for one network. */
export type IndexerRecords =
  | { readonly state: "unset" }
  | { readonly state: "ok"; readonly records: RunRecord[]; readonly lagBlocks: number | null }
  | { readonly state: "failed"; readonly reason: string };

/** The indexer's latest run records for `network`, when it names one. */
export async function readIndexerRecords(network: "testnet" | "mainnet", base: string | undefined, fetchImpl: typeof fetch = fetch): Promise<IndexerRecords> {
  if (base === undefined) return { state: "unset" };
  try {
    const response = await fetchImpl(`${base}/run-records?limit=100`, { headers: { accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(8_000) });
    if (response.status !== 200) return { state: "failed", reason: `the indexer answered HTTP ${response.status}` };
    const body = (await response.json()) as { index?: { lagBlocks?: unknown } };
    const records = recordsFromIndexer(network, body);
    if (records === undefined) return { state: "failed", reason: "the indexer's answer has no records" };
    return { state: "ok", records, lagBlocks: typeof body.index?.lagBlocks === "number" ? body.index.lagBlocks : null };
  } catch (error) {
    return { state: "failed", reason: `the indexer could not be reached (${error instanceof Error ? error.message : String(error)})` };
  }
}
