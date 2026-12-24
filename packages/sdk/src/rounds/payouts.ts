/**
 * Reads a payout list: who is paid, how much, and why.
 *
 * A list comes as CSV (a header row, then one row per person) or as plain
 * objects from a project's own records. Amounts are decimal text in coins
 * (`1.25`), or whole base units under another name, and never pass through a
 * floating-point number. Nothing is guessed: a row that cannot be read exactly
 * is refused, and every such row is named by its line in the file, all of them
 * at once, so a person fixes the file in one go.
 */

import { createHash } from "node:crypto";

import { formatBaseUnits, isMeAddress, MAX_TREE_LINES, MEC, ok, parseDisplayAmount, UINT128_MAX, USDT, type MeAsset, type Result } from "@tabai/shared";

import { validationError } from "../errors.js";
import { quoted } from "../text.js";

/** One person to pay, as a caller hands it over. Give `amount` (coins) or `baseAmount` (base units), not both. */
export interface PayoutInput {
  /** The person's main ME Pass address (`me1...`). */
  readonly address: string;
  /** Coins, as decimal text: `"1.25"`. A number is refused, because 0.1 is not exact as one. */
  readonly amount?: string;
  /** Whole base units of the round's coin (`umec`: 8 decimals, `uusdt`: 6). */
  readonly baseAmount?: string | bigint;
  /** What the payment is for. The chain and the published tree hold only its SHA-256. */
  readonly note?: string;
}

/** One person to pay, read and checked. */
export interface Payout {
  /** The line of the CSV file, or the place in the list from 1. */
  readonly line: number;
  readonly address: string;
  /** Base units. */
  readonly amount: bigint;
  readonly note: string;
  /** The ME ID the payment is pinned to, once it is: a line of a sealed tree names one. */
  readonly did?: string;
}

export interface PayoutList {
  readonly payouts: readonly Payout[];
  /** Base units of `denom`. */
  readonly total: bigint;
  readonly denom: string;
  /** SHA-256 of the records the list was read from; the round carries it on chain as `records_hash`. */
  readonly recordsHash: string;
  /** CSV columns that were not read. */
  readonly ignored: readonly string[];
}

export const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** The symbol and decimals of a coin a round can pay, or `undefined` for one this package does not know. */
export const payoutAsset = (denom: string): MeAsset | undefined => [MEC, USDT].find((asset) => asset.denom === denom);

/** How many bad rows one refusal spells out. */
const PROBLEMS_SHOWN = 20;

interface Problem {
  readonly line: number;
  readonly message: string;
}

const refuse = (what: string, problems: readonly Problem[]): Result<never> => {
  const shown = problems.slice(0, PROBLEMS_SHOWN).map((problem) => `${what} ${problem.line}: ${problem.message}`);
  if (problems.length > PROBLEMS_SHOWN) shown.push(`and ${problems.length - PROBLEMS_SHOWN} more`);
  return validationError("PAYOUTS_INVALID", `the payout list cannot be used:\n  ${shown.join("\n  ")}`, {
    details: { problems: problems.length, lines: problems.slice(0, 200).map((problem) => problem.line).join(",") },
  });
};

function readAmount(input: PayoutInput, asset: MeAsset | undefined, denom: string): bigint | string {
  const { amount, baseAmount } = input;
  if (amount !== undefined && baseAmount !== undefined) return "give the amount in coins or in base units, not both";
  let base: bigint | undefined;
  if (baseAmount !== undefined) {
    if (typeof baseAmount === "number") return "a base amount must be text or a bigint, never a number";
    if (typeof baseAmount !== "bigint" && !/^[0-9]{1,39}$/.test(baseAmount.trim())) return `${quoted(baseAmount)} is not a whole number of ${denom}`;
    base = BigInt(baseAmount);
  } else {
    if (amount === undefined) return "it has no amount";
    if (typeof amount !== "string") return "an amount must be text such as \"1.25\", never a number, which cannot hold every decimal exactly";
    if (amount.trim() === "") return "it has no amount";
    if (asset === undefined) return `the decimals of ${denom} are not known here; give base units`;
    base = parseDisplayAmount(amount, asset.decimals);
    if (base === undefined) {
      const places = /^\s*[0-9]+\.([0-9]+)\s*$/.exec(amount)?.[1]?.length;
      return places !== undefined && places > asset.decimals
        ? `${amount.trim()} has ${places} decimal places, and ${asset.symbol} has ${asset.decimals}`
        : `${quoted(amount)} is not an amount; write digits with a point for decimals and no separators, such as 1250.5`;
    }
  }
  if (base <= 0n) return "the amount must be above zero";
  if (base > UINT128_MAX) return "the amount is larger than the chain can hold";
  return base;
}

function collect(rows: readonly { readonly line: number; readonly input: PayoutInput }[], denom: string, what: string): Result<Pick<PayoutList, "payouts" | "total">> {
  const asset = payoutAsset(denom);
  const problems: Problem[] = [];
  const payouts: Payout[] = [];
  const seen = new Map<string, number>();
  let total = 0n;
  for (const { line, input } of rows) {
    const add = (message: string): void => {
      problems.push({ line, message });
    };
    const address = typeof input.address === "string" ? input.address.trim() : "";
    if (address === "") add("it has no address");
    else if (!isMeAddress(address)) add(`${quoted(address)} is not a me1 address`);
    else {
      const earlier = seen.get(address);
      if (earlier !== undefined) add(`${address} is already on ${what} ${earlier}; a round pays each person once, so put all they are owed on one ${what}`);
      else seen.set(address, line);
    }
    const amount = readAmount(input, asset, denom);
    if (typeof amount === "string") add(amount);
    else total += amount;
    const note = input.note ?? "";
    if (typeof note !== "string") add("a note must be text");
    if (typeof amount !== "string") payouts.push({ line, address, amount, note: typeof note === "string" ? note.trim() : "" });
  }
  if (problems.length > 0) return refuse(what, problems);
  if (payouts.length === 0) return validationError("PAYOUTS_EMPTY", "the payout list has no rows, so there is nobody to pay");
  if (payouts.length > MAX_TREE_LINES) return validationError("PAYOUTS_TOO_MANY", `the payout list has ${payouts.length} rows; one round pays at most ${MAX_TREE_LINES}`);
  if (total > UINT128_MAX) return validationError("PAYOUTS_INVALID", "the amounts add up to more than the chain can hold");
  return ok({ payouts, total });
}

// ---------------------------------------------------------------- plain objects

/** Reads a payout list from a project's own records. A bad entry is named by its place in the list, from 1. */
export function payoutsFrom(entries: readonly PayoutInput[], options: { readonly denom?: string } = {}): Result<PayoutList> {
  const denom = options.denom ?? MEC.denom;
  if (!Array.isArray(entries)) return validationError("PAYOUTS_INVALID", "the payout list must be an array of { address, amount, note }");
  const read = collect(
    entries.map((entry: PayoutInput, index) => ({ line: index + 1, input: typeof entry === "object" && entry !== null ? entry : { address: "" } })),
    denom,
    "entry",
  );
  if (!read.ok) return read;
  const records = JSON.stringify(read.value.payouts.map((payout) => [payout.address, payout.amount.toString(10), payout.note]));
  return ok({ ...read.value, denom, recordsHash: sha256Hex(`${denom}\n${records}`), ignored: [] });
}

// ---------------------------------------------------------------- CSV

interface CsvRow {
  readonly line: number;
  readonly cells: readonly string[];
}

/** RFC 4180 rows with the file line each one starts on; rows with nothing in them are passed over. */
function csvRows(text: string): Result<CsvRow[]> {
  const rows: CsvRow[] = [];
  let cells: string[] = [];
  let cell = "";
  let line = 1;
  let started = 1;
  let quoted = false;
  let closed = false;
  const endCell = (): void => {
    cells.push(cell);
    cell = "";
    closed = false;
  };
  const endRow = (): void => {
    endCell();
    if (cells.some((text) => text.trim() !== "")) rows.push({ line: started, cells });
    cells = [];
  };
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at];
    if (quoted) {
      if (char === '"' && text[at + 1] === '"') {
        cell += '"';
        at += 1;
      } else if (char === '"') {
        quoted = false;
        closed = true;
      } else {
        if (char === "\n") line += 1;
        cell += char;
      }
      continue;
    }
    if (char === ",") endCell();
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[at + 1] === "\n") at += 1;
      endRow();
      line += 1;
      started = line;
    } else if (char === '"' && cell.trim() === "" && !closed) {
      cell = "";
      quoted = true;
    } else if (closed && char !== " " && char !== "\t") {
      return validationError("CSV_INVALID", `line ${line}: there is text after a closing quote; write a quote inside a quoted cell twice`);
    } else if (!closed) cell += char;
  }
  if (quoted) return validationError("CSV_INVALID", `line ${started}: a quoted cell is never closed`);
  if (cell !== "" || cells.length > 0 || closed) endRow();
  return ok(rows);
}

/** Header names this reader knows, compared without case, spaces, hyphens or underscores. */
const COLUMNS = {
  address: ["address", "meaddress", "wallet", "payee", "recipient"],
  amount: ["amount"],
  baseAmount: ["baseamount", "baseunits", "amountbase"],
  note: ["note", "memo", "reason", "description"],
} as const;

const columnOf = (name: string): keyof typeof COLUMNS | undefined => {
  const plain = name.toLowerCase().replace(/[\s_-]+/g, "");
  return (Object.keys(COLUMNS) as (keyof typeof COLUMNS)[]).find((key) => (COLUMNS[key] as readonly string[]).includes(plain));
};

/**
 * Reads a payout list from CSV text. The first row names the columns:
 * `address`, then `amount` (coins, such as 1.25) or `base_amount` (whole base
 * units), and optionally `note`. Other columns are passed over and listed in
 * `ignored`. A bad row is named by its line in the file.
 */
export function readPayoutCsv(text: string, options: { readonly denom?: string } = {}): Result<PayoutList> {
  const denom = options.denom ?? MEC.denom;
  const rows = csvRows(text.replace(/^\uFEFF/, ""));
  if (!rows.ok) return rows;
  const [header, ...body] = rows.value;
  if (header === undefined) return validationError("PAYOUTS_EMPTY", "the payout file is empty");
  const place: Partial<Record<keyof typeof COLUMNS, number>> = {};
  const ignored: string[] = [];
  for (const [index, name] of header.cells.entries()) {
    const column = columnOf(name);
    if (column === undefined) {
      ignored.push(name.trim());
      continue;
    }
    if (place[column] !== undefined) return validationError("CSV_HEADER_INVALID", `line ${header.line}: two columns are both read as the ${column === "baseAmount" ? "base amount" : column}; keep one`);
    place[column] = index;
  }
  if (place.address === undefined || (place.amount === undefined) === (place.baseAmount === undefined)) {
    const separator = header.cells.length === 1 ? /[;\t]/.exec(header.cells[0] ?? "")?.[0] : undefined;
    const why =
      separator !== undefined
        ? `the columns are separated by ${separator === ";" ? "semicolons" : "tabs"}; save the file with commas`
        : place.address !== undefined && place.amount !== undefined
          ? "it has both an amount and a base amount column; keep one"
          : "the first row must name the columns: address, amount (in coins) and, if you like, note";
    return validationError("CSV_HEADER_INVALID", `line ${header.line}: ${why}`);
  }
  const wrong = body.filter((row) => row.cells.length !== header.cells.length);
  if (wrong.length > 0) {
    // A shifted cell would put the wrong text in the amount column, and an unquoted "1,250" does exactly that.
    return refuse(
      "line",
      wrong.map((row) => ({ line: row.line, message: `it has ${row.cells.length} cells and the header has ${header.cells.length}; a cell holding a comma needs quotes around it` })),
    );
  }
  const cell = (row: CsvRow, column: keyof typeof COLUMNS): string | undefined => (place[column] === undefined ? undefined : row.cells[place[column]]);
  const read = collect(
    body.map((row) => {
      const amount = cell(row, "amount");
      const baseAmount = cell(row, "baseAmount");
      return {
        line: row.line,
        input: {
          address: cell(row, "address") ?? "",
          ...(amount === undefined ? {} : { amount }),
          ...(baseAmount === undefined ? {} : { baseAmount }),
          note: cell(row, "note") ?? "",
        },
      };
    }),
    denom,
    "line",
  );
  if (!read.ok) return read;
  return ok({ ...read.value, denom, recordsHash: sha256Hex(text), ignored });
}

/** `1.25 MEC (125000000 umec)`: an amount in coins and in base units. */
export function payoutWords(base: bigint, denom: string): string {
  const asset = payoutAsset(denom);
  return asset === undefined ? `${base} ${denom}` : `${formatBaseUnits(base, asset.decimals)} ${asset.symbol} (${base} ${denom})`;
}
