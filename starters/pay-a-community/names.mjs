/** Naming the round's files and its contract, writing its list out, and printing what other people wrote. */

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

/** The file beside it with the list the approvers read. */
export const listName = (title) => recordName(title).replace(/\.round\.json$/, ".list.csv");

/** The payouts as the CSV that `tab round approve --csv` holds against the round: address, base units and note. */
export const listCsv = (payouts) => `address,base_amount,note\n${payouts.map(({ address, amount, note }) => `${address},${amount},"${note.replaceAll('"', '""')}"\n`).join("")}`;

/** Which contract a run uses. `named` is TAB_ROUNDS_ADDRESS, or undefined for Tab's own. */
export const contractLine = (address, network, named) => `Contract ${address} on ${network}, ${named === undefined ? "Tab's own" : "from TAB_ROUNDS_ADDRESS"}`;

/** What each approver runs. It names the contract unless that is Tab's own, as the round of that number there is somebody else's. */
export const approveCommand = (roundId, network, named) => `${named === undefined ? "" : `TAB_ROUNDS_ADDRESS=${named} `}npx -y @trytabai/sdk round approve ${roundId} --tree <the tree> --csv <the list> --network ${network} --key-file <their key>`;

/** The text without what a terminal acts on or does not show: a name in a list could otherwise clear your screen and write its own result there. */
export const plain = (text) => text.replace(/(?!\n)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu, "");

/** The same, on one line. */
export const plainLine = (text) => plain(text.replace(/[\r\n\t]+/g, " "));
