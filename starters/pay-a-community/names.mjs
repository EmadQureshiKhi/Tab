/** Naming the round's record, and printing what other people wrote. */

import { createHash } from "node:crypto";

/**
 * The file that keeps a round's record: what a title has in a-z and 0-9, to
 * read, and a hash of all of it, so that two titles in any script never share
 * a record.
 */
export function recordName(title) {
  const readable = title.toLowerCase().match(/[a-z0-9]+/g)?.join("-").slice(0, 40) ?? "round";
  return `${readable}-${createHash("sha256").update(title).digest("hex").slice(0, 12)}.round.json`;
}

/** The text without what a terminal acts on or does not show: a name in a list could otherwise clear your screen and write its own result there. */
export const plain = (text) => text.replace(/(?!\n)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu, "");

/** The same, on one line. */
export const plainLine = (text) => plain(text.replace(/[\r\n\t]+/g, " "));
