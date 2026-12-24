/**
 * The calling app's name, as the sentences use it. An app that passes no
 * `appName` is "this app", so every sentence reads either way.
 */
export interface AppWords {
  readonly name: string;
  /** The same at the start of a sentence. */
  readonly start: string;
  /** For ids: lower-case letters and digits only. */
  readonly slug: string;
}

export function appWords(appName: string | undefined): AppWords {
  const name = appName?.trim() ?? "";
  if (name === "") return { name: "this app", start: "This app", slug: "app" };
  return { name, start: name, slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "") || "app" };
}
