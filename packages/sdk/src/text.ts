/**
 * Text that came from somebody else (a payout list, a node, a contract, an
 * indexer) on its way to a terminal. A terminal acts on control characters,
 * so one name in a list could clear the screen and draw a result of its own;
 * and characters that show nothing, or turn the order around, make one text
 * look like another.
 */

/** Every such character but the line feed and the tab, which this package writes itself. */
const UNSEEN = /(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

/** The text without them, for a person to read. */
export const plainText = (text: string): string => text.replace(UNSEEN, "");

/** The same on one line: a line break in somebody else's text is not a line of ours. */
export const plainLine = (text: string): string => plainText(text.replace(/[\r\n\t]+/g, " "));

/** The text with them written as JSON escapes: a JSON document stays valid, and whoever parses it reads exactly what was there. */
export const plainJson = (text: string): string =>
  text.replace(UNSEEN, (char) => Array.from({ length: char.length }, (_, at) => `\\u${char.charCodeAt(at).toString(16).padStart(4, "0")}`).join(""));

/** A piece of somebody else's text, quoted inside a message of ours: a line break in it is shown, never made. */
export const quoted = (text: string): string => plainJson(JSON.stringify(text));
