/** Text written by strangers, made safe to put beside our own words. */

/**
 * `value` without the characters that could make it read as something else.
 * A validator's name, a contract's label, a round's title and a memo are
 * written by strangers, and a direction mark, an invisible character or a line
 * break in one could rearrange or pad the sentence around it.
 */
export const clean = (value: string): string => value.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}]+/gu, " ").trim();

/** A copy of `item` with each of its own strings {@link clean}. */
export const cleaned = <T extends object>(item: T): T => Object.fromEntries(Object.entries(item).map(([key, value]) => [key, typeof value === "string" ? clean(value) : value])) as T;

/** `value` cut to `most` characters, saying that it was. */
export const cut = (value: string, most = 200): string => (value.length <= most ? value : `${value.slice(0, most)}... (cut here; it has ${value.length} characters)`);
