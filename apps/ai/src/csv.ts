/**
 * A strict RFC 4180 reader for task records.
 *
 * Fields are separated by commas, records by CRLF or LF; a field may be
 * quoted, with `""` for a quote inside. A quote inside an unquoted field, an
 * unterminated quote, or text after a closing quote is an error rather than a
 * guess. A leading byte-order mark is ignored; blank lines are skipped.
 */

import { err, ok, type Result } from "@tabai/shared";

/** Most records the drafter reads. */
export const MAX_CSV_ROWS = 5_000;
/** Most fields per record. */
export const MAX_CSV_COLUMNS = 64;

const bad = (message: string, line: number): Result<never> =>
  err({ category: "VALIDATION", code: "CSV_INVALID", message: `${message} (line ${line})`, retryable: false, details: { line } });

/** The records of `text`, each a list of fields, without blank lines. */
export function parseCsv(text: string): Result<string[][]> {
  const source = text.startsWith("﻿") ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let afterQuote = false;
  let line = 1;
  const endField = (): void => {
    row.push(field);
    field = "";
    afterQuote = false;
  };
  const endRow = (): Result<null> => {
    endField();
    if (!(row.length === 1 && row[0] === "")) {
      if (row.length > MAX_CSV_COLUMNS) return bad(`a record has more than ${MAX_CSV_COLUMNS} fields`, line);
      rows.push(row);
      if (rows.length > MAX_CSV_ROWS) return bad(`the records hold more than ${MAX_CSV_ROWS} rows`, line);
    }
    row = [];
    return ok(null);
  };
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quoted) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
          afterQuote = true;
        }
      } else {
        if (char === "\n") line += 1;
        field += char;
      }
      continue;
    }
    if (char === ",") {
      endField();
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[index + 1] === "\n") index += 1;
      const ended = endRow();
      if (!ended.ok) return ended;
      line += 1;
    } else if (char === '"') {
      if (field.length > 0 || afterQuote) return bad("a quote appears inside an unquoted field", line);
      quoted = true;
    } else {
      if (afterQuote) return bad("text follows a closing quote", line);
      field += char;
    }
  }
  if (quoted) return bad("a quoted field is never closed", line);
  const ended = endRow();
  if (!ended.ok) return ended;
  return ok(rows);
}
