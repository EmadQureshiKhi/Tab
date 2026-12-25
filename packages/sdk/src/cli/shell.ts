/** Commands that are printed for somebody to paste into a shell. */

/** One word of one. */
export const shellWord = (text: string): string => (/^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`);

/** What it needs to stay on this network; testnet is the default. */
export const onNetwork = (key: string): string => (key === "testnet" ? "" : ` --network ${key}`);
