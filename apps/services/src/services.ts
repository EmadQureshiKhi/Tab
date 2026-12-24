/**
 * Tab's own paid services and their tools, keyed by the service ids the
 * services file (`services.json`) lists and the deploy step registers:
 *
 * - `tab.explain`, Transaction explainer: `explain.tx`, `explain.msgs`.
 * - `tab.watch`, Transaction and bridge watcher: `watch.tx`, `watch.address`, `watch.bridge`.
 * - `tab.demo.c`, ME ID check: `meid.lookup` (the one first-generation service
 *   kept; its id is registered on chain and cannot be renamed).
 * - `tab.grants`, Authorisation reviewer: `grants.review`.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { Deployment } from "@trytabai/explain";
import { err, ok, type Result } from "@tabai/shared";

import { createService, type ToolHandler } from "./app.js";
import { explainMessages, explainTx } from "./explain-tool.js";
import { reviewGrants } from "./grants.js";
import { lookupTool } from "./meid.js";
import type { NetworkReads } from "./reads.js";
import type { SummaryClient } from "./summary.js";
import { watchAddress, watchBridge, watchTx } from "./watch.js";

/** The services file beside this package. */
export const SERVICES_FILE = fileURLToPath(new URL("../services.json", import.meta.url));

export interface ServiceDeps {
  readonly networks: NetworkReads;
  /** Tab's contracts per chain id (for explaining calls to them and reading agents' authorisations). */
  readonly deployments?: Readonly<Record<string, Deployment>>;
  /** Present when the service has an Anthropic key, for `explain.*` with `"summary": true`. */
  readonly summary?: SummaryClient | undefined;
  /** The clock grant expiries are judged by (milliseconds); injected in tests. */
  readonly now?: () => number;
}

/** The tools of each service. */
export function serviceTools(deps: ServiceDeps): Readonly<Record<string, Readonly<Record<string, ToolHandler>>>> {
  const deployments = deps.deployments ?? {};
  const explainDeps = { networks: deps.networks, deployments, summary: deps.summary };
  return {
    "tab.explain": {
      "explain.tx": (body) => explainTx(body, explainDeps),
      "explain.msgs": (body) => explainMessages(body, explainDeps),
    },
    "tab.watch": {
      "watch.tx": (body) => watchTx(body, deps.networks),
      "watch.address": (body) => watchAddress(body, deps.networks),
      "watch.bridge": (body) => watchBridge(body, deps.networks),
    },
    "tab.demo.c": {
      "meid.lookup": (body) => lookupTool(body, deps.networks),
    },
    "tab.grants": {
      "grants.review": (body) => reviewGrants(body, deps.networks, deployments, deps.now),
    },
  };
}

export interface ListedService {
  readonly serviceId: string;
  readonly name: string;
  readonly port: number;
}

/** The service ids, names and ports the services file lists. */
export function listedServices(path: string = SERVICES_FILE): Result<readonly ListedService[]> {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { services?: { serviceId?: unknown; name?: unknown; port?: unknown }[] };
    const services = (raw.services ?? []).map((entry) => ({ serviceId: String(entry.serviceId), name: String(entry.name), port: Number(entry.port) }));
    if (services.length === 0 || services.some((s) => !Number.isInteger(s.port))) throw new Error("bad");
    return ok(services);
  } catch {
    return err({ category: "VALIDATION", code: "SERVICES_FILE_INVALID", message: `cannot read the services in ${path}`, retryable: false });
  }
}

/** One Hono app per listed service that has tools here. */
export function serviceApps(deps: ServiceDeps, listed: readonly ListedService[], token?: string) {
  const tools = serviceTools(deps);
  return listed.flatMap((service) => {
    const own = tools[service.serviceId];
    if (own === undefined) return [];
    return [{ ...service, app: createService({ serviceId: service.serviceId, name: service.name, tools: own, ...(token === undefined ? {} : { token }) }) }];
  });
}
