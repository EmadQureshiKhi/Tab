/**
 * The split hash of a payout round, exactly as `tab_types::rounds::split_bytes`
 * builds it: the lines `tab-on-me/split/v1`, the round id, the split version,
 * then `<address> <amount> <note hash hex>` per payee in index order, joined by
 * `\n` with no trailing newline. Approvers' devices recompute it before
 * approving; `golden/claims.json` in tab-types holds the vectors.
 */

import { sha256Hex } from "./bytes.js";

export const SPLIT_DOMAIN = "tab-on-me/split/v1";

/** Most lines one `append_lines` carries, so one execute reads at most 50 ME IDs. */
export const MAX_LINES_PER_APPEND = 50;
/** Most lines per round in this build. */
export const MAX_LINES_PER_ROUND = 200;

/** One payee line as `append_lines` takes it. */
export interface SplitLine {
  readonly address: string;
  /** Base units, decimal. */
  readonly amount: string;
  /** SHA-256 of the line's note, lowercase hex. */
  readonly note_hash: string;
}

/** The canonical split bytes as text. */
export function splitBytesText(roundId: number, splitVersion: number, lines: readonly SplitLine[]): string {
  return [
    SPLIT_DOMAIN,
    String(roundId),
    String(splitVersion),
    ...lines.map((line) => `${line.address} ${line.amount} ${line.note_hash.toLowerCase()}`),
  ].join("\n");
}

/** SHA-256 of the split bytes, lowercase hex: what `seal_split` stores and `approve_split` names. */
export const splitHash = (roundId: number, splitVersion: number, lines: readonly SplitLine[]): string =>
  sha256Hex(splitBytesText(roundId, splitVersion, lines));

/** The note hash of a line: SHA-256 of the note's UTF-8 bytes, lowercase hex. */
export const noteHash = (note: string): string => sha256Hex(note);
