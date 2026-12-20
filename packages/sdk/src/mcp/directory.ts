/**
 * The endpoint directory: where each service is called, which the chain does
 * not record.
 *
 * Two sources, merged with the more specific first: the `services` list of
 * `tab.config` (or the server options), then `TAB_SERVICE_DIRECTORY`, which is
 * either a JSON file path or an http(s) URL answering the same document, such
 * as a Tab gateway's `GET /services`:
 *
 * ```json
 * { "services": [{ "serviceId": "tab.explain", "name": "Transaction explainer", "endpoint": "http://127.0.0.1:44010/tab.explain",
 *                  "description": "...", "tools": [{ "tool": "explain.tx", "description": "..." }] }] }
 * ```
 *
 * A directory only says where to call. Prices, operators and Bonds are always
 * read from the chain, so a wrong directory can route a call nowhere useful but
 * can never change what is charged. An endpoint that is plain `http` is kept
 * only on this machine: anywhere else, whoever sits in between could send the
 * agent's signed claim on with a question of their own.
 */

import { readFile } from "node:fs/promises";

import { isServiceId, ok, type Result } from "@tabai/shared";

import { upstreamError } from "../errors.js";
import type { TabServiceEntry } from "../payments/config.js";
import { asArray, asString, field, isRecord } from "./json.js";

/** One directory entry, with the descriptions a model reads. */
export interface DirectoryEntry extends TabServiceEntry {
  readonly description?: string;
  readonly tools?: Readonly<Record<string, string>>;
}

/** Fetches a directory URL. A host `fetch` satisfies it. */
export type DirectoryFetch = (url: string, init: Readonly<Record<string, unknown>>) => Promise<{ readonly status: number; json(): Promise<unknown> }>;

/** Reads the entries out of a directory document; entries without an id and an http(s) endpoint are skipped. */
export function directoryEntries(document: unknown): readonly DirectoryEntry[] {
  return asArray(field(document, "services")).flatMap((entry): DirectoryEntry[] => {
    const serviceId = asString(field(entry, "serviceId"), "");
    const endpoint = asString(field(entry, "endpoint"), "");
    if (!isServiceId(serviceId) || !/^https?:\/\/\S+$/.test(endpoint)) return [];
    const tools: Record<string, string> = {};
    for (const tool of asArray(field(entry, "tools"))) {
      const name = asString(field(tool, "tool"), "");
      if (name !== "") tools[name] = asString(field(tool, "description"), "");
    }
    const name = field(entry, "name");
    const description = field(entry, "description");
    return [
      {
        serviceId,
        endpoint,
        ...(typeof name === "string" ? { name } : {}),
        ...(typeof description === "string" ? { description } : {}),
        tools,
      },
    ];
  });
}

/** Whether a call to `endpoint` stays private: `https`, or `http` to this machine or to a name that only resolves locally (`.localhost`, `.test`). */
export function privateEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    return url.protocol === "https:" || (url.protocol === "http:" && /^(localhost|127\.0\.0\.1|\[::1\]|.+\.(localhost|test))$/.test(url.hostname));
  } catch {
    return false;
  }
}

export interface ServiceDirectory {
  /** Every entry, configured ones first; loads the directory source on first use. */
  entries(): Promise<Result<ReadonlyMap<string, DirectoryEntry>>>;
}

export function createServiceDirectory(options: {
  readonly configured: readonly TabServiceEntry[];
  readonly source: string | undefined;
  readonly fetchImpl?: DirectoryFetch;
  readonly timeoutMs?: number;
}): ServiceDirectory {
  let loaded: Promise<Result<readonly DirectoryEntry[]>> | undefined;

  const load = async (source: string): Promise<Result<readonly DirectoryEntry[]>> => {
    try {
      if (/^https?:\/\//.test(source)) {
        const send = options.fetchImpl ?? (globalThis.fetch as unknown as DirectoryFetch);
        const response = await send(source, { method: "GET", headers: { accept: "application/json" }, signal: AbortSignal.timeout(options.timeoutMs ?? 10_000) });
        if (response.status !== 200) return upstreamError("SERVICE_DIRECTORY_UNREADABLE", `the service directory at ${source} answered ${response.status}`);
        return ok(directoryEntries(await response.json()));
      }
      const document = JSON.parse(await readFile(source, "utf8")) as unknown;
      if (!isRecord(document)) return upstreamError("SERVICE_DIRECTORY_UNREADABLE", `${source} is not a JSON object`);
      return ok(directoryEntries(document));
    } catch (error) {
      return upstreamError("SERVICE_DIRECTORY_UNREADABLE", `the service directory ${source} could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  return {
    async entries() {
      const merged = new Map<string, DirectoryEntry>();
      for (const entry of options.configured) merged.set(entry.serviceId, entry);
      if (options.source !== undefined) {
        loaded ??= load(options.source).then((result) => {
          if (!result.ok) loaded = undefined;
          return result;
        });
        const listed = await loaded;
        if (!listed.ok) {
          if (merged.size === 0) return listed;
        } else {
          for (const entry of listed.value) if (!merged.has(entry.serviceId) && privateEndpoint(entry.endpoint)) merged.set(entry.serviceId, entry);
        }
      }
      return ok(merged);
    },
  };
}
