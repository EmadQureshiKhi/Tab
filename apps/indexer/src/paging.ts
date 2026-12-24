/**
 * Keyset pagination: a page asks for rows strictly past a key, never for an
 * offset, so rows written while a caller pages cannot shift a page. Cursors
 * are opaque base64url tokens carrying a version and the key of the last row
 * served; a cursor of another version is refused by name.
 */

import { err, ok, type Result } from "@tabai/shared";

import type { Position } from "./rows.js";

export const DEFAULT_PAGE_SIZE = 50;
/** A cap, not a courtesy: the API is unauthenticated, so `limit` is the one knob a caller can turn. */
export const MAX_PAGE_SIZE = 200;
const VERSION = "v2";

/** The most a Postgres `integer` column holds: a position in a block, a line's or a version's number. Heights and ids are `bigint`. */
export const MAX_INTEGER = 2_147_483_647;

/** Text without control characters or halves of a character: nothing on chain is named with one, and Postgres refuses some of them. */
export const isPlainText = (text: string): boolean => !/[\p{Cc}\p{Cs}]/u.test(text);

const invalid = (code: string, message: string): Result<never> => err({ category: "VALIDATION", code, message, retryable: false });

/** A cursor over a chain position. */
export const positionCursor = (position: Position): string =>
  Buffer.from(`${VERSION}|p|${position.height}|${position.txIndex}|${position.eventIndex}`, "utf8").toString("base64url");

/** A cursor over a text key (a service id, a round id). */
export const keyCursor = (key: string): string => Buffer.from(`${VERSION}|k|${key}`, "utf8").toString("base64url");

function split(token: string): Result<string[]> {
  const parts = Buffer.from(token, "base64url").toString("utf8").split("|");
  if (parts[0] !== VERSION) return invalid("CURSOR_VERSION_UNKNOWN", `the cursor is not a ${VERSION} cursor of this API`);
  return ok(parts.slice(1));
}

export function readPositionCursor(raw: string | undefined): Result<Position | null> {
  if (raw === undefined || raw.trim() === "") return ok(null);
  const parts = split(raw.trim());
  if (!parts.ok) return parts;
  const [kind, ...numbers] = parts.value;
  if (kind !== "p" || numbers.length !== 3 || !numbers.every((value) => /^\d{1,15}$/.test(value))) {
    return invalid("CURSOR_MALFORMED", "the cursor does not name a chain position");
  }
  const [height, txIndex, eventIndex] = numbers.map(Number) as [number, number, number];
  if (txIndex > MAX_INTEGER || eventIndex > MAX_INTEGER) return invalid("CURSOR_MALFORMED", "the cursor does not name a chain position");
  return ok({ height, txIndex, eventIndex });
}

export function readKeyCursor(raw: string | undefined): Result<string | null> {
  if (raw === undefined || raw.trim() === "") return ok(null);
  const parts = split(raw.trim());
  if (!parts.ok) return parts;
  const [kind, ...rest] = parts.value;
  if (kind !== "k" || rest.length === 0) return invalid("CURSOR_MALFORMED", "the cursor does not name a key");
  return ok(rest.join("|"));
}

/** `limit`: absent means the default; out of range is refused, not clamped. */
export function readPageSize(raw: string | undefined): Result<number> {
  if (raw === undefined || raw.trim() === "") return ok(DEFAULT_PAGE_SIZE);
  if (!/^\d+$/.test(raw.trim())) return invalid("LIMIT_MALFORMED", "limit must be a whole number");
  const value = Number(raw.trim());
  if (value < 1 || value > MAX_PAGE_SIZE) return invalid("LIMIT_OUT_OF_RANGE", `limit must be between 1 and ${MAX_PAGE_SIZE}`);
  return ok(value);
}

/** Cuts an over-fetched list (`size + 1` rows) into a page and the next cursor. */
export function page<T>(rows: readonly T[], size: number, cursorOf: (row: T) => string): { items: readonly T[]; nextCursor: string | null } {
  const items = rows.slice(0, size);
  const last = items.at(-1);
  return { items, nextCursor: rows.length > size && last !== undefined ? cursorOf(last) : null };
}
