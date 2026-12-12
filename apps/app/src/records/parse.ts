/**
 * Run records: every transaction the product made, per network, read from
 * `deploy/records/*.json` and `RUN_RECORDS.md` when it is present.
 *
 * Records are written by different tools, so they are read by shape rather
 * than by schema: any object with a 64-digit hex `hash` is a transaction,
 * named by the path of keys that leads to it (`txs.whoami`,
 * `superseded.txs.store`). In the Markdown file, every table row holding a
 * hash is one, named by the row's first cell.
 */

export interface RunRecord {
  readonly network: "testnet" | "mainnet" | "unknown";
  readonly source: string;
  readonly label: string;
  readonly hash: string;
  readonly height: number | undefined;
  readonly at: string | undefined;
  /** A note such as "superseded" when the record says so. */
  readonly note: string | undefined;
  /**
   * Set for a transaction made to be refused (`expect_failure`), such as
   * registering without an ME ID: it failed on purpose, and the reason is the
   * contract's own words.
   */
  readonly refused?: { readonly reason: string } | undefined;
}

/** The contract's own words in a failed transaction's log. */
export function refusalReason(log: string): string {
  const text = log.replace(/^failed to execute message; message index: \d+: /, "");
  const match = /^([\s\S]*?): execute wasm contract failed/.exec(text);
  return (match?.[1] ?? text).trim().slice(0, 300) || "refused";
}

const HASH = /^[0-9A-Fa-f]{64}$/;

const networkOf = (value: unknown, fileName: string): RunRecord["network"] => {
  if (value === "testnet" || value === "mainnet") return value;
  if (fileName.startsWith("testnet")) return "testnet";
  if (fileName.startsWith("mainnet")) return "mainnet";
  return "unknown";
};

/** The transactions in one JSON record file. */
export function recordsFromJson(fileName: string, document: unknown): RunRecord[] {
  if (typeof document !== "object" || document === null) return [];
  const top = document as Record<string, unknown>;
  const network = networkOf(top["network"], fileName);
  const out: RunRecord[] = [];
  // `superseded` is the note for everything under a `superseded` entry, naming its code id once one is seen.
  const walk = (value: unknown, path: string[], superseded: string | undefined) => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, [...path, String(index)], superseded));
      return;
    }
    if (typeof value !== "object" || value === null) return;
    const record = value as Record<string, unknown>;
    const codeId = record["code_id"];
    if (superseded === "superseded" && (typeof codeId === "number" || (typeof codeId === "string" && /^\d+$/.test(codeId)))) superseded = `superseded code ${codeId}`;
    if (typeof record["hash"] === "string" && HASH.test(record["hash"])) {
      const refused = record["expect_failure"] === true ? { reason: refusalReason(typeof record["log"] === "string" ? record["log"] : "") } : undefined;
      out.push({
        network,
        source: fileName,
        // The badge says "superseded"; the label keeps only what the transaction did.
        label: path.filter((part) => part !== "txs" && part !== "superseded" && !/^\d+$/.test(part)).join(" ") || "transaction",
        hash: record["hash"].toUpperCase(),
        height: typeof record["height"] === "number" ? record["height"] : undefined,
        at: typeof record["at"] === "string" ? record["at"] : undefined,
        note: superseded,
        ...(refused === undefined ? {} : { refused }),
      });
    }
    for (const [key, child] of Object.entries(record)) {
      if (key === "hash") continue;
      walk(child, [...path, key], superseded ?? (key === "superseded" ? "superseded" : undefined));
    }
  };
  walk(top, [], undefined);
  return out;
}

/** The transactions in `RUN_RECORDS.md`: table rows holding a hash. */
export function recordsFromMarkdown(text: string): RunRecord[] {
  const out: RunRecord[] = [];
  let section: RunRecord["network"] = "unknown";
  for (const line of text.split("\n")) {
    if (/^#+ .*mainnet/i.test(line)) section = "mainnet";
    else if (/^#+ .*testnet/i.test(line)) section = "testnet";
    if (!line.trim().startsWith("|")) continue;
    const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
    const hash = cells.map((cell) => /\b([0-9A-Fa-f]{64})\b/.exec(cell)?.[1]).find((value) => value !== undefined);
    if (hash === undefined) continue;
    const named = cells.find((cell) => /^(testnet|mainnet)$/i.test(cell))?.toLowerCase();
    const label = (cells[0] ?? "transaction").replace(/[`*]/g, "");
    const heightCell = cells.slice(1).find((cell) => /^[0-9]{1,15}$/.test(cell));
    out.push({
      network: named === "testnet" || named === "mainnet" ? named : section,
      source: "RUN_RECORDS.md",
      label,
      hash: hash.toUpperCase(),
      height: heightCell === undefined ? undefined : Number(heightCell),
      at: undefined,
      note: /superseded code \d+/i.exec(label)?.[0] ?? (/superseded/i.test(label) ? "superseded" : undefined),
      ...(/refused by design/i.test(label) ? { refused: { reason: "refused by design" } } : {}),
    });
  }
  return out;
}

/**
 * One list without repeats, newest first. Give the structured records first:
 * the first group naming a hash wins, and a later group only fills fields the
 * winner lacks (a height, a time, a note, a refusal), so a row never loses what
 * the deploy record knew.
 */
export function mergeRecords(groups: readonly (readonly RunRecord[])[]): RunRecord[] {
  const seen = new Map<string, RunRecord>();
  for (const group of groups) {
    for (const record of group) {
      const first = seen.get(record.hash);
      if (first === undefined) {
        seen.set(record.hash, record);
        continue;
      }
      seen.set(record.hash, {
        ...first,
        height: first.height ?? record.height,
        at: first.at ?? record.at,
        note: first.note ?? record.note,
        ...(first.refused === undefined && record.refused !== undefined ? { refused: record.refused } : {}),
      });
    }
  }
  // Newest first by time, then by height for rows with no time.
  return [...seen.values()].sort((a, b) => (b.at ?? "").localeCompare(a.at ?? "") || (b.height ?? 0) - (a.height ?? 0));
}

/** The indexer's `/run-records` answer, as run records of one network. */
export function recordsFromIndexer(network: "testnet" | "mainnet", body: unknown): RunRecord[] | undefined {
  const records = (body as { records?: unknown } | null)?.records;
  if (!Array.isArray(records)) return undefined;
  const out: RunRecord[] = [];
  for (const raw of records as Record<string, unknown>[]) {
    const hash = raw["txHash"];
    if (typeof hash !== "string" || !HASH.test(hash)) continue;
    const events = Array.isArray(raw["events"]) ? [...new Set((raw["events"] as unknown[]).filter((e): e is string => typeof e === "string"))] : [];
    const time = raw["time"];
    out.push({
      network,
      source: "indexer",
      label: events.length === 0 ? "transaction" : events.join(", "),
      hash: hash.toUpperCase(),
      height: typeof raw["height"] === "number" ? raw["height"] : undefined,
      at: typeof time === "string" ? time : typeof time === "number" ? new Date(time * 1000).toISOString() : undefined,
      note: Number(raw["notApplied"] ?? 0) > 0 ? "not all events applied" : undefined,
    });
  }
  return out;
}
