/**
 * Rewrites `golden/explanations.json` (Tab contract messages),
 * `golden/named.json` (their sentences for somebody who did not sign them) and
 * `golden/delegation.json` (delegated settlement) from the current explainer.
 * Run it with `pnpm --filter @trytabai/explain golden` only after a deliberate
 * change, then read the diff: the golden files are the review surface for
 * every sentence, amount, recipient line and warning the sign sheet shows.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { explain, explainDelegation, type Explanation } from "../src/index.js";
import { CASES, CAST, setup } from "./cases.js";
import { DELEGATION_CASES, setupDelegation } from "./delegation-cases.js";
import { namedSentences } from "./named.js";

export const GOLDEN_PATH = join(dirname(fileURLToPath(import.meta.url)), "golden", "explanations.json");
const NAMED_PATH = join(dirname(GOLDEN_PATH), "named.json");
const DELEGATION_PATH = join(dirname(GOLDEN_PATH), "delegation.json");

const out: Record<string, Explanation> = {};
for (const c of CASES) {
  const { input, host } = setup(c);
  out[c.name] = await explain(input, host);
}
mkdirSync(dirname(GOLDEN_PATH), { recursive: true });
writeFileSync(GOLDEN_PATH, `${JSON.stringify({ cast: CAST, cases: out }, null, 2)}\n`);
console.log(`wrote ${CASES.length} explanations to ${GOLDEN_PATH}`);
writeFileSync(NAMED_PATH, `${JSON.stringify(namedSentences(out), null, 2)}\n`);

const delegation: Record<string, unknown> = {};
for (const c of DELEGATION_CASES) {
  const { input, host } = setupDelegation(c);
  delegation[c.name] = await explainDelegation(input, host);
}
writeFileSync(DELEGATION_PATH, `${JSON.stringify(delegation, null, 2)}\n`);
console.log(`wrote ${DELEGATION_CASES.length} delegation explanations to ${DELEGATION_PATH}`);
