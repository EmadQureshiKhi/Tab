/** The golden sheets' sentences as {@link namedSheet} tells them to somebody who did not sign them. */

import { namedSheet } from "../src/chain/naming.js";
import type { Explanation } from "../src/index.js";

/** By case; one sentence said in many cases is listed at the first. */
export function namedSentences(cases: Readonly<Record<string, Explanation>>): Record<string, string> {
  const out: Record<string, string> = {};
  const seen = new Set<string>();
  for (const [name, sheet] of Object.entries(cases)) {
    if (sheet.status !== "explained" || seen.has(sheet.sentence)) continue;
    seen.add(sheet.sentence);
    out[name] = namedSheet(sheet, null).sentence;
  }
  return out;
}
