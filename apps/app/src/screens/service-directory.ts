/**
 * What a service says about itself: its name, what it does and what each tool
 * takes, from a gateway's `GET /services` directory (the chain records no
 * descriptions). The app shows it beside what the chain says; prices, owners,
 * Bonds and tiers always come from the chain, so a wrong directory can only
 * describe a service badly, never change what it charges.
 */

import { isServiceId, isToolName } from "@tabai/shared";

import type { NetworkKey } from "../config/contracts";

export interface DirectoryTool {
  readonly tool: string;
  readonly description: string;
}

export interface DirectoryEntry {
  readonly serviceId: string;
  readonly name: string;
  readonly description: string;
  readonly endpoint: string | null;
  readonly tools: readonly DirectoryTool[];
}

const text = (value: unknown, max: number): string => (typeof value === "string" ? value.trim().slice(0, max) : "");
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The entries of a directory document; malformed entries are dropped, long text is cut. */
export function parseDirectory(document: unknown): DirectoryEntry[] {
  const list = isRecord(document) && Array.isArray(document["services"]) ? document["services"] : [];
  return list.slice(0, 200).flatMap((entry): DirectoryEntry[] => {
    if (!isRecord(entry) || !isServiceId(entry["serviceId"])) return [];
    const endpoint = text(entry["endpoint"], 300);
    const tools = (Array.isArray(entry["tools"]) ? entry["tools"] : []).slice(0, 64).flatMap((tool): DirectoryTool[] =>
      isRecord(tool) && isToolName(tool["tool"]) ? [{ tool: tool["tool"], description: text(tool["description"], 600) }] : [],
    );
    return [
      {
        serviceId: entry["serviceId"],
        name: text(entry["name"], 80),
        description: text(entry["description"], 600),
        endpoint: /^https?:\/\/\S+$/.test(endpoint) ? endpoint : null,
        tools,
      },
    ];
  });
}

/** The directory's URL for `network` (the server's `NEXT_PUBLIC_SERVICE_DIRECTORY_<NETWORK>`), or undefined. */
export function directoryUrl(network: NetworkKey, env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  const raw = env[`NEXT_PUBLIC_SERVICE_DIRECTORY_${network.toUpperCase()}`]?.trim();
  if (raw === undefined || raw === "") return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** The directory through this app's own route, keyed by service id; empty when none is configured or it cannot be read. */
export async function loadDirectory(network: NetworkKey, fetchImpl: typeof fetch = fetch): Promise<ReadonlyMap<string, DirectoryEntry>> {
  try {
    const response = await fetchImpl(`/api/services/${network}`, { headers: { accept: "application/json" } });
    if (!response.ok) return new Map();
    return new Map(parseDirectory(await response.json()).map((entry) => [entry.serviceId, entry]));
  } catch {
    return new Map();
  }
}
