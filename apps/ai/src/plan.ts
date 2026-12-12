/**
 * The allocation plan of a Merkle-mode draft.
 *
 * A round of thousands of payees cannot be written line by line by the model
 * (one answer is capped at 1,000 lines and 32k tokens), so in Merkle mode the
 * model reads only the rule, the CSV header, column summaries and a bounded
 * sample of rows, and answers with a small plan: which column holds the
 * payee's address, which column or fixed text is each line's note, and how
 * the pool divides into groups (all rows, or rows whose column equals a
 * value), each taking a share of the pool in basis points and dividing it
 * equally or by a numeric column. Code then applies the plan to every row
 * exactly and deterministically.
 *
 * The plan is model output and never trusted: `readPlan` refuses unknown
 * keys, unknown kinds, columns not in the header, values that occur in no
 * row, a group singling out an address, shares that do not add up to the
 * whole pool, and anything else it cannot read exactly. A plan it refuses
 * proposes nothing; the model is never asked to repair it.
 */

import { err, isMeAddress, ok, type Result, type TabError } from "@tabai/shared";
import { z } from "zod";

/** Records shown to the model: the first {@link SAMPLE_HEAD} and an even spread of the rest. */
export const MERKLE_SAMPLE_ROWS = 40;
const SAMPLE_HEAD = 20;
/** Longest cell text shown to the model. */
export const SAMPLE_CELL_CHARS = 120;
/** A column with at most this many distinct values has them listed for the model. */
export const MAX_LISTED_VALUES = 20;
/** Most groups a plan may have. */
export const MAX_PLAN_GROUPS = 8;
/** Longest fixed note and longest group value. */
export const MAX_NOTE_CHARS = 120;
export const MAX_VALUE_CHARS = 200;
/** A whole pool in basis points. */
export const WHOLE_BPS = 10_000;
/** Weights are read as decimals with at most six fraction digits, scaled to whole numbers. */
export const WEIGHT_DECIMALS = 6;
const WEIGHT_SCALE = 10n ** BigInt(WEIGHT_DECIMALS);
const WEIGHT_TEXT = new RegExp(`^(0|[1-9][0-9]{0,29})(\\.[0-9]{1,${WEIGHT_DECIMALS}})?$`);

/** What the model is asked for (structured output). Validated again, strictly, by {@link readPlan}. */
export const MERKLE_PLAN_OUTPUT = z.object({
  expressible: z.boolean().describe("false when the rule cannot be expressed as this plan without guessing; then say why in `refusal`."),
  refusal: z.string().nullable().describe("Why the rule cannot be expressed, in one sentence; null when `expressible` is true."),
  address_column: z.string().nullable().describe("The header name of the column holding each payee's me1 address, copied exactly."),
  note: z
    .object({
      kind: z.enum(["column", "fixed"]).describe("`column`: each line's note is that row's cell; `fixed`: every line has the same note text."),
      column: z.string().nullable().describe("The header name of the note column (kind `column`), else null."),
      text: z.string().nullable().describe("The note for every line, at most 120 characters (kind `fixed`), else null."),
    })
    .nullable(),
  groups: z
    .array(
      z.object({
        match: z.object({
          kind: z.enum(["all", "equals"]).describe("`equals`: rows whose `column` cell equals `value` exactly; `all`: every row no earlier group took (last group only)."),
          column: z.string().nullable(),
          value: z.string().nullable(),
        }),
        share_bps: z.number().int().describe("This group's share of the pool in basis points; all groups add up to exactly 10000."),
        weight: z.object({
          kind: z.enum(["equal", "column"]).describe("`equal`: each payee in the group gets the same; `column`: shares follow the numbers in `column`."),
          column: z.string().nullable(),
        }),
      }),
    )
    .describe("Each row belongs to the first group it matches; a row matching none is not paid."),
});

export type PlanMatch = { readonly kind: "all" } | { readonly kind: "equals"; readonly column: string; readonly value: string };
export type PlanWeight = { readonly kind: "equal" } | { readonly kind: "column"; readonly column: string };
export interface PlanGroup {
  readonly match: PlanMatch;
  readonly share_bps: number;
  readonly weight: PlanWeight;
}
/** A plan that passed {@link readPlan}: every column is in the header, every kind known. */
export interface MerklePlan {
  readonly address_column: string;
  readonly note: { readonly kind: "column"; readonly column: string } | { readonly kind: "fixed"; readonly text: string };
  readonly groups: readonly PlanGroup[];
}

/** The task records as Merkle mode reads them: a header row, then records of exactly as many fields. */
export interface Table {
  readonly header: readonly string[];
  readonly records: readonly (readonly string[])[];
}

const planError = (message: string): Result<never> =>
  err({ category: "UPSTREAM", code: "PLAN_INVALID", message: `the model's plan ${message}; nothing was proposed`, retryable: true });

const notApplicable = (message: string, details?: TabError["details"]): Result<never> =>
  err({ category: "VALIDATION", code: "PLAN_NOT_APPLICABLE", message, retryable: false, ...(details === undefined ? {} : { details }) });

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** Reads the header and records strictly: names 1 to 64 characters, unique, not an address; every record as wide as the header. */
export function readTable(rows: readonly (readonly string[])[]): Result<Table> {
  const bad = (message: string): Result<never> => err({ category: "VALIDATION", code: "CSV_INVALID", message, retryable: false });
  const [first, ...records] = rows;
  if (first === undefined || records.length === 0) return bad("Merkle mode needs a header row and at least one record");
  const header = first.map((name) => name.trim());
  const seen = new Set<string>();
  for (const name of header) {
    if (name.length === 0 || name.length > 64 || CONTROL.test(name)) return bad("every header name must be 1 to 64 characters of printable text");
    if (isMeAddress(name)) return bad("the first row holds an address, so it is not a header naming the columns; Merkle mode needs one");
    if (seen.has(name)) return bad(`the header names the column "${name}" twice`);
    seen.add(name);
  }
  for (const [index, record] of records.entries()) {
    if (record.length !== header.length) return bad(`record ${index + 1} has ${record.length} fields, and the header has ${header.length}`);
  }
  return ok({ header, records });
}

/** A weight cell as a whole number scaled by 10^6, or `undefined` when it is not a plain non-negative decimal. */
export function parseWeight(text: string): bigint | undefined {
  const match = WEIGHT_TEXT.exec(text.trim());
  if (match === null) return undefined;
  const fraction = (match[2] ?? ".").slice(1).padEnd(WEIGHT_DECIMALS, "0");
  return BigInt(match[1] ?? "0") * WEIGHT_SCALE + BigInt(fraction);
}

/** Exactly these keys, or the name of the first unexpected or missing one. */
function exactKeys(value: unknown, keys: readonly string[]): Record<string, unknown> | string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "is not an object";
  const record = value as Record<string, unknown>;
  const extra = Object.keys(record).filter((key) => !keys.includes(key));
  if (extra.length > 0) return `carries a field the drafter does not take (${extra.join(", ")})`;
  const missing = keys.filter((key) => !Object.prototype.hasOwnProperty.call(record, key));
  if (missing.length > 0) return `lacks ${missing.join(", ")}`;
  return record;
}

const printableLine = (text: string, max: number): boolean => text.trim().length > 0 && text.length <= max && !CONTROL.test(text);

/**
 * Reads the model's plan against the table, refusing anything it cannot read
 * exactly. Never repairs a plan.
 */
export function readPlan(output: unknown, table: Table): Result<MerklePlan> {
  const top = exactKeys(output, ["expressible", "refusal", "address_column", "note", "groups"]);
  if (typeof top === "string") return planError(top);
  if (top["expressible"] === false) {
    const why = typeof top["refusal"] === "string" ? top["refusal"].replace(CONTROL, " ").slice(0, 300).trim() : "";
    return err({
      category: "VALIDATION",
      code: "RULE_NOT_EXPRESSIBLE",
      message: `the rule cannot be applied as an allocation plan${why.length > 0 ? `: ${why}` : ""}; restate the rule (equal or column-weighted shares, optionally by groups with a percentage each)`,
      retryable: false,
    });
  }
  if (top["expressible"] !== true) return planError("does not say whether the rule is expressible");
  if (top["refusal"] !== null && top["refusal"] !== "") return planError("gives a refusal while saying the rule is expressible");

  const columns = new Set(table.header);
  const column = (value: unknown, what: string): string | Result<never> => {
    if (typeof value !== "string") return planError(`names no ${what}`);
    if (!columns.has(value)) return planError(`names ${JSON.stringify(value.slice(0, 64))} as the ${what}, and the records have no such column`);
    return value;
  };

  const address = column(top["address_column"], "address column");
  if (typeof address !== "string") return address;
  const addressAt = table.header.indexOf(address);
  if (!table.records.some((record) => isMeAddress((record[addressAt] ?? "").trim()))) {
    return planError(`names "${address}" as the address column, and it holds no me1 address`);
  }

  const noteRecord = exactKeys(top["note"], ["kind", "column", "text"]);
  if (typeof noteRecord === "string") return planError(`note ${noteRecord}`);
  let note: MerklePlan["note"];
  if (noteRecord["kind"] === "column") {
    if (noteRecord["text"] !== null) return planError("gives a note text for a note column");
    const name = column(noteRecord["column"], "note column");
    if (typeof name !== "string") return name;
    if (name === address) return planError("uses the address column as the note");
    note = { kind: "column", column: name };
  } else if (noteRecord["kind"] === "fixed") {
    if (noteRecord["column"] !== null) return planError("names a note column for a fixed note");
    const text = noteRecord["text"];
    if (typeof text !== "string" || !printableLine(text, MAX_NOTE_CHARS)) return planError(`gives a fixed note that is not one line of 1 to ${MAX_NOTE_CHARS} characters`);
    note = { kind: "fixed", text: text.trim() };
  } else return planError("uses an unknown note kind");

  const rawGroups = top["groups"];
  if (!Array.isArray(rawGroups) || rawGroups.length === 0 || rawGroups.length > MAX_PLAN_GROUPS) {
    return planError(`must have 1 to ${MAX_PLAN_GROUPS} groups`);
  }
  const groups: PlanGroup[] = [];
  const matched = new Set<string>();
  let bps = 0;
  for (const [position, raw] of rawGroups.entries()) {
    const where = `group ${position + 1}`;
    const group = exactKeys(raw, ["match", "share_bps", "weight"]);
    if (typeof group === "string") return planError(`${where} ${group}`);
    const share = group["share_bps"];
    if (typeof share !== "number" || !Number.isInteger(share) || share < 1 || share > WHOLE_BPS) return planError(`${where} has a share that is not 1 to ${WHOLE_BPS} basis points`);
    bps += share;

    const match = exactKeys(group["match"], ["kind", "column", "value"]);
    if (typeof match === "string") return planError(`${where} match ${match}`);
    let planMatch: PlanMatch;
    if (match["kind"] === "all") {
      if (match["column"] !== null || match["value"] !== null) return planError(`${where} matches all rows yet names a column or value`);
      if (position !== rawGroups.length - 1) return planError(`${where} matches all rows, which only the last group may`);
      planMatch = { kind: "all" };
    } else if (match["kind"] === "equals") {
      const name = column(match["column"], `${where} match column`);
      if (typeof name !== "string") return name;
      // A group may select by role or category, never single out a payee by address.
      if (name === address) return planError(`${where} selects rows by address`);
      const value = match["value"];
      if (typeof value !== "string" || !printableLine(value, MAX_VALUE_CHARS)) return planError(`${where} matches a value that is not one line of 1 to ${MAX_VALUE_CHARS} characters`);
      const at = table.header.indexOf(name);
      if (!table.records.some((record) => (record[at] ?? "").trim() === value)) return planError(`${where} matches "${name}" = ${JSON.stringify(value.slice(0, 64))}, which no record holds`);
      const key = `${name}\n${value}`;
      if (matched.has(key)) return planError(`${where} repeats an earlier group's match`);
      matched.add(key);
      planMatch = { kind: "equals", column: name, value };
    } else return planError(`${where} uses an unknown match kind`);

    const weight = exactKeys(group["weight"], ["kind", "column"]);
    if (typeof weight === "string") return planError(`${where} weight ${weight}`);
    let planWeight: PlanWeight;
    if (weight["kind"] === "equal") {
      if (weight["column"] !== null) return planError(`${where} weighs equally yet names a column`);
      planWeight = { kind: "equal" };
    } else if (weight["kind"] === "column") {
      const name = column(weight["column"], `${where} weight column`);
      if (typeof name !== "string") return name;
      if (name === address) return planError(`${where} weighs by the address column`);
      planWeight = { kind: "column", column: name };
    } else return planError(`${where} uses an unknown weight kind`);
    groups.push({ match: planMatch, share_bps: share, weight: planWeight });
  }
  if (bps !== WHOLE_BPS) return planError(`gives groups ${bps} basis points in all, not the whole pool (${WHOLE_BPS})`);
  return ok({ address_column: address, note, groups });
}

/** One payee as the plan pays it, before any check. */
export interface PlannedLine {
  /** Position among the payees, in order of first appearance in the records. */
  readonly index: number;
  /** 1-based number of the payee's first record (the header is not counted). */
  readonly row: number;
  /** The address cell, trimmed. */
  readonly address: string;
  /** Base units: the sum of the payee's shares across groups. */
  readonly amount: bigint;
  /** The line's note: the first record's note cell, trimmed, or the fixed text. */
  readonly reason: string;
}

export interface AppliedPlan {
  readonly lines: readonly PlannedLine[];
  /** Records no group matched (not paid). */
  readonly unmatched: number;
  /** Each group's part of the pool, and how much of it found no payee with a positive weight. */
  readonly groups: readonly { readonly pool: bigint; readonly payees: number; readonly unpaid: bigint }[];
}

/** `rows` as `records 3, 17, 22`, at most five named. */
const recordsText = (rows: readonly number[]): string =>
  `record${rows.length === 1 ? "" : "s"} ${rows.slice(0, 5).join(", ")}${rows.length > 5 ? ` and ${rows.length - 5} more` : ""}`;

/**
 * Applies a validated plan to every record: each group takes its basis
 * points of the pool (largest remainder over the groups), divides them over
 * its payees by largest remainder, and a payee in several groups receives
 * the sum. Fails, rather than guesses, when a weight cell is not a number.
 */
export function applyPlan(
  plan: MerklePlan,
  table: Table,
  pool: bigint,
  apportion: (total: bigint, weights: readonly bigint[]) => bigint[],
): Result<AppliedPlan> {
  const at = (name: string): number => table.header.indexOf(name);
  const addressAt = at(plan.address_column);
  const groupPools = apportion(
    pool,
    plan.groups.map((group) => BigInt(group.share_bps)),
  );
  // Rows in each group by payee key, in first-appearance order. An invalid address keeps its own row as a key, so it is flagged alone.
  const members = plan.groups.map(() => new Map<string, bigint>());
  const firstRow = new Map<string, number>();
  const unreadable: number[] = [];
  let unmatched = 0;
  table.records.forEach((record, position) => {
    const group = plan.groups.findIndex(({ match }) => match.kind === "all" || (record[at(match.column)] ?? "").trim() === match.value);
    if (group === -1) {
      unmatched += 1;
      return;
    }
    const address = (record[addressAt] ?? "").trim();
    const key = isMeAddress(address) ? address : `\u0000${position}`;
    const weightPlan = plan.groups[group]?.weight ?? { kind: "equal" };
    let weight = 1n;
    if (weightPlan.kind === "column") {
      const parsed = parseWeight(record[at(weightPlan.column)] ?? "");
      if (parsed === undefined) {
        unreadable.push(position + 1);
        return;
      }
      weight = parsed;
    }
    const map = members[group];
    if (map === undefined) return;
    if (!firstRow.has(key)) firstRow.set(key, position);
    // Equal shares are per payee, however many records name them; column weights add up.
    map.set(key, weightPlan.kind === "equal" ? 1n : (map.get(key) ?? 0n) + weight);
  });
  if (unreadable.length > 0) {
    const columns = [...new Set(plan.groups.flatMap(({ weight }) => (weight.kind === "column" ? [weight.column] : [])))];
    return notApplicable(
      `the plan weighs shares by ${columns.map((name) => `"${name}"`).join(" and ")}, and ${recordsText(unreadable)} hold no plain non-negative number there (at most ${WEIGHT_DECIMALS} decimals, no separators); fix the records or restate the rule`,
      { unreadable_records: unreadable.length },
    );
  }
  const amounts = new Map<string, bigint>();
  const groups = plan.groups.map((_, group) => {
    const map = members[group] ?? new Map<string, bigint>();
    const keys = [...map.keys()];
    const groupPool = groupPools[group] ?? 0n;
    const shares = apportion(
      groupPool,
      keys.map((key) => map.get(key) ?? 0n),
    );
    keys.forEach((key, position) => amounts.set(key, (amounts.get(key) ?? 0n) + (shares[position] ?? 0n)));
    const paid = shares.reduce((sum, share) => sum + share, 0n);
    return { pool: groupPool, payees: keys.length, unpaid: groupPool - paid };
  });
  const noteAt = plan.note.kind === "column" ? at(plan.note.column) : -1;
  const lines = [...firstRow.entries()]
    .sort((a, b) => a[1] - b[1])
    .map(([key, position], index): PlannedLine => {
      const record = table.records[position] ?? [];
      return {
        index,
        row: position + 1,
        address: (record[addressAt] ?? "").trim(),
        amount: amounts.get(key) ?? 0n,
        reason: plan.note.kind === "fixed" ? plan.note.text : (record[noteAt] ?? "").trim(),
      };
    });
  return ok({ lines, unmatched, groups });
}

/** One CSV field, quoted when it holds a comma, quote or line break. */
const field = (text: string): string => (/[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}...` : text);

/** The records shown to the model: the first ones and an even spread of the rest, in order. */
export function sampleRecords(count: number, size: number = MERKLE_SAMPLE_ROWS): number[] {
  if (count <= size) return Array.from({ length: count }, (_, index) => index);
  const picked = new Set<number>(Array.from({ length: Math.min(SAMPLE_HEAD, size) }, (_, index) => index));
  const spread = size - picked.size;
  for (let step = 1; step <= spread; step += 1) picked.add(SAMPLE_HEAD + Math.floor((step * (count - SAMPLE_HEAD - 1)) / spread));
  for (let index = 0; picked.size < size && index < count; index += 1) picked.add(index);
  return [...picked].sort((a, b) => a - b);
}

/** What the model reads about each column, computed from every record. */
export function columnSummaries(table: Table): string[] {
  return table.header.map((name, at) => {
    const cells = table.records.map((record) => (record[at] ?? "").trim());
    const addresses = cells.filter((cell) => isMeAddress(cell)).length;
    const numbers = cells.filter((cell) => parseWeight(cell) !== undefined).length;
    const distinct = [...new Set(cells.filter((cell) => cell.length > 0))];
    const values =
      distinct.length <= MAX_LISTED_VALUES ? `values: ${distinct.map((value) => JSON.stringify(clip(value, 60))).join(", ")}` : `${distinct.length} distinct values`;
    return `${JSON.stringify(name)}: ${addresses} me1 addresses, ${numbers} plain numbers, ${values}`;
  });
}

/** The sampled records as CSV under the header, each cell clipped. */
export function sampleCsv(table: Table): string {
  const rows = [table.header, ...sampleRecords(table.records.length).map((index) => table.records[index] ?? [])];
  return rows.map((row) => row.map((cell) => field(clip(cell, SAMPLE_CELL_CHARS))).join(",")).join("\n");
}
