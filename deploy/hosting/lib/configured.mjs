/**
 * Whether each hosted service will start for real or answer "not_configured",
 * judged from its planned environment with the same rules the container's
 * entry point applies (deploy/hosting/run/launch.mjs). A secret reference
 * counts as set.
 */

import { APPS, missingConfig } from "../run/launch.mjs";
import { SERVICES } from "./plan.mjs";

const APP_OF = {
  "tab-gateway": "gateway",
  "tab-indexer": "indexer",
  "tab-keeper": "keeper",
  "tab-ai": "ai",
  "tab-ai-mainnet": "ai",
  "tab-indexer-mainnet": "indexer",
  "tab-gateway-mainnet": "gateway",
  "tab-keeper-mainnet": "keeper",
};

const BASE = new Set(SERVICES);

/** `{ [service]: { ok, missing } }` for every service in `envByService`. */
export function configured(envByService) {
  const out = {};
  for (const [service, app] of Object.entries(APP_OF)) {
    // A service the plan does not deploy (a mainnet writer before it is enabled) has no verdict.
    if (envByService[service] === undefined && !BASE.has(service)) continue;
    const entries = envByService[service] ?? [];
    const names = Object.fromEntries(entries.map((entry) => [entry.name, entry.valueFrom !== undefined ? "secret" : entry.value]));
    const missing = missingConfig(APPS[app], names);
    out[service] = { ok: missing.length === 0, missing };
  }
  return out;
}
